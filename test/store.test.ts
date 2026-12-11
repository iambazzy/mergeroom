import assert from "node:assert/strict";
import { appendFile, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Doc } from "../src/core/doc.ts";
import type { Op } from "../src/core/types.ts";
import { RoomStore } from "../src/server/store.ts";
import type { StoreOptions } from "../src/server/store.ts";
import { ALPHABET, rng } from "./helpers.ts";

const OPTS: StoreOptions = { fsync: true, keyframeEvery: 25, commitDelayMs: 0 };

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), "mergeroom-store-"));
}

/** Write `count` random ops through a store, mirroring them in a plain Doc. */
async function fill(dir: string, count: number, seed = 1, opts = OPTS): Promise<{ text: string; ops: Op[] }> {
  const { store, doc } = await RoomStore.open(dir, opts, "~server", { patches: false });
  const author = new Doc("author");
  const R = rng(seed);
  const all: Op[] = [];
  while (all.length < count) {
    if (author.length > 3 && R.chance(0.3)) author.delete(R.int(author.length - 1), 1);
    else author.insert(R.int(author.length + 1), R.pick(ALPHABET));
    for (const op of author.takeUnsent()) {
      doc.applyRemote([op]);
      store.append(op);
      all.push(op);
      if (store.keyframeDue()) void store.keyframe(doc.snapshot());
    }
  }
  await store.durable();
  const text = doc.text;
  await store.close();
  return { text, ops: all };
}

describe("write-ahead log", () => {
  it("restores exactly what was written", async () => {
    const dir = await tmp();
    const { text } = await fill(dir, 300);
    const { store, doc } = await RoomStore.open(dir, OPTS, "~server", { patches: false });
    assert.equal(doc.text, text);
    assert.equal(store.n, 300);
    assert.equal(store.recoveredTail, false);
    await store.close();
    await rm(dir, { recursive: true });
  });

  it("starts from the newest keyframe and replays only the tail", async () => {
    const dir = await tmp();
    await fill(dir, 130);
    const snaps = (await readdir(dir)).filter((f) => f.startsWith("snap-"));
    assert.ok(snaps.length >= 4, `expected several keyframes, got ${snaps.length}`);
    const replayed: number[] = [];
    const { store } = await RoomStore.open(dir, OPTS, "~server", { patches: false }, undefined, (op) => replayed.push(op.q));
    assert.ok(replayed.length < 30, `replayed ${replayed.length} ops: keyframe was not used`);
    await store.close();
  });

  it("discards a torn final record after a crash and keeps everything before it", async () => {
    const dir = await tmp();
    const { text } = await fill(dir, 80, 2);
    const size = (await stat(join(dir, "wal.ndjson"))).size;
    await appendFile(join(dir, "wal.ndjson"), '3f2a1b0c {"n":81,"ts":1,"op":{"t":"i","r":"x"'); // power cut mid-write
    const { store, doc } = await RoomStore.open(dir, OPTS, "~server", { patches: false });
    assert.equal(store.recoveredTail, true);
    assert.equal(doc.text, text);
    assert.equal((await stat(join(dir, "wal.ndjson"))).size, size, "the torn bytes were removed");
    await store.close();
  });

  it("stops at a corrupted record (bad checksum) and cuts the log there", async () => {
    const dir = await tmp();
    await fill(dir, 60, 3, { ...OPTS, keyframeEvery: 10_000 });
    const path = join(dir, "wal.ndjson");
    const lines = (await readFile(path, "utf8")).split("\n");
    lines[40] = lines[40]!.replace(/"op":/, '"op" :'); // the checksum no longer matches
    await writeFile(path, lines.join("\n"));
    const { store } = await RoomStore.open(dir, { ...OPTS, keyframeEvery: 10_000 }, "~server", { patches: false });
    assert.equal(store.n, 40);
    assert.equal(store.recoveredTail, true);
    await store.close();
  });

  it("ignores a keyframe that points past the end of the log", async () => {
    const dir = await tmp();
    const { ops } = await fill(dir, 120, 4);
    const path = join(dir, "wal.ndjson");
    // Simulate losing the tail of the log (unflushed pages) while a newer keyframe exists.
    await truncate(path, Math.floor((await stat(path)).size * 0.5));
    const { store, doc } = await RoomStore.open(dir, OPTS, "~server", { patches: false });
    assert.ok(store.n > 0 && store.n < 120, `recovered ${store.n} ops`);
    // Whatever survives must be an exact prefix of history, never a mixture.
    const prefix = new Doc("check", { patches: false });
    prefix.applyRemote(ops.slice(0, store.n));
    assert.equal(doc.text, prefix.text);
    await store.close();
  });

  it("keeps working after recovering from a torn write", async () => {
    const dir = await tmp();
    await fill(dir, 40, 6);
    await appendFile(join(dir, "wal.ndjson"), "deadbeef {\"n\":41,");
    const first = await RoomStore.open(dir, OPTS, "~server", { patches: false });
    const author = new Doc("late");
    author.insert(0, "after the crash");
    for (const op of author.takeUnsent()) {
      first.doc.applyRemote([op]);
      first.store.append(op);
    }
    await first.store.durable();
    const text = first.doc.text;
    await first.store.close();
    const second = await RoomStore.open(dir, OPTS, "~server", { patches: false });
    assert.equal(second.store.recoveredTail, false);
    assert.equal(second.doc.text, text);
    assert.equal(second.store.n, 41);
    await second.store.close();
  });

  it("group commit: many appends share few fsyncs", async () => {
    const dir = await tmp();
    const { Metrics } = await import("../src/server/metrics.ts");
    const metrics = new Metrics();
    const { store } = await RoomStore.open(dir, OPTS, "~server", { patches: false }, metrics);
    const author = new Doc("a");
    for (let i = 0; i < 500; i++) {
      author.insert(author.length, "x");
      for (const op of author.takeUnsent()) store.append(op);
    }
    await store.durable();
    const commits = Number(/mergeroom_commit_ms_count (\d+)/.exec(metrics.render())?.[1]);
    assert.ok(commits <= 5, `500 appends took ${commits} fsyncs`);
    assert.equal(store.n, 500);
    await store.close();
  });
});

describe("time travel", () => {
  it("rebuilds the document at any past op", async () => {
    const dir = await tmp();
    const { ops } = await fill(dir, 200, 5);
    const { store } = await RoomStore.open(dir, OPTS, "~server", { patches: false });
    const R = rng(8);
    for (let i = 0; i < 25; i++) {
      const n = R.int(201);
      const expected = new Doc("ref", { patches: false });
      expected.applyRemote(ops.slice(0, n));
      const got = await store.at(n);
      assert.equal(got.n, n);
      assert.equal(got.doc.text, expected.text, `at ${n}`);
    }
    await store.close();
  });
});
