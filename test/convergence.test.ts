import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Doc } from "../src/core/doc.ts";
import type { Op } from "../src/core/types.ts";
import { ALPHABET, rng } from "./helpers.ts";

interface Flight {
  op: Op;
  to: number;
}

/**
 * Run one randomized scenario: replicas edit concurrently while a hostile network delivers ops in
 * random order, sometimes twice. Then everything is delivered and all replicas must agree.
 */
function scenario(seed: number, replicas: number, steps: number, opts: { snapshots?: boolean } = {}): Doc[] {
  const R = rng(seed);
  let docs = Array.from({ length: replicas }, (_, i) => new Doc(`r${i}`));
  const flights: Flight[] = [];
  const all: Op[] = []; // everything ever issued: what a server's log would hold

  const send = (from: number) => {
    for (const op of docs[from]!.takeUnsent()) {
      all.push(op);
      for (let to = 0; to < replicas; to++) if (to !== from) flights.push({ op, to });
    }
  };
  const deliverOne = () => {
    const i = R.int(flights.length);
    const f = flights[i]!;
    docs[f.to]!.applyRemote([f.op]);
    if (!R.chance(0.15)) flights.splice(i, 1); // 15%: it stays in flight and will arrive again
  };

  for (let s = 0; s < steps; s++) {
    const who = R.int(replicas);
    const d = docs[who]!;
    const roll = R.next();
    if (roll < 0.5 || d.length === 0) {
      const len = 1 + R.int(R.chance(0.1) ? 20 : 3);
      let text = "";
      for (let k = 0; k < len; k++) text += R.pick(ALPHABET);
      d.insert(R.int(d.length + 1), text);
    } else if (roll < 0.75) {
      const at = R.int(d.length);
      d.delete(at, 1 + R.int(Math.min(6, d.length - at)));
    } else if (roll < 0.8) {
      d.set(R.pick(["title", "color"]), R.int(1000));
    } else if (opts.snapshots && roll < 0.84) {
      send(who);
      const restored = Doc.fromSnapshot(d.replica, d.snapshot());
      docs[who] = restored;
      // Like a reconnect: whatever the snapshot lacks is sent again, as a server would from its log.
      for (const op of all) if ((restored.vv.get(op.r) ?? 0) < op.q) flights.push({ op, to: who });
    }
    if (R.chance(0.6)) send(who);
    for (let k = R.int(4); k > 0 && flights.length > 0; k--) deliverOne();
  }
  for (let i = 0; i < replicas; i++) send(i);
  // Drain: keep delivering in random order until the network is empty.
  while (flights.length > 0) deliverOne();
  return docs;
}

function assertConverged(docs: Doc[], label: string): void {
  const first = docs[0]!;
  for (const d of docs) {
    assert.equal(d.text, first.text, `${label}: replica ${d.replica} text diverged`);
    assert.equal(d.pendingOps, 0, `${label}: ops stuck waiting for history`);
    assert.deepEqual(d.snapshot().runs, first.snapshot().runs, `${label}: internal order diverged`);
    assert.deepEqual(
      Object.fromEntries(d.keys().map((k) => [k, d.get(k)])),
      Object.fromEntries(first.keys().map((k) => [k, first.get(k)])),
      `${label}: registers diverged`,
    );
  }
}

describe("convergence under a hostile network", () => {
  it("2 replicas, 300 seeds", () => {
    for (let seed = 1; seed <= 300; seed++) assertConverged(scenario(seed, 2, 60), `seed ${seed}`);
  });

  it("3 replicas, 200 seeds", () => {
    for (let seed = 1000; seed < 1200; seed++) assertConverged(scenario(seed, 3, 80), `seed ${seed}`);
  });

  it("5 replicas, 100 seeds, long histories", () => {
    for (let seed = 5000; seed < 5100; seed++) assertConverged(scenario(seed, 5, 250), `seed ${seed}`);
  });

  it("converges when replicas are rebuilt from snapshots mid-run", () => {
    for (let seed = 9000; seed < 9150; seed++) assertConverged(scenario(seed, 3, 120, { snapshots: true }), `seed ${seed}`);
  });

  it("the final text is independent of delivery order", () => {
    // Same edits, two different random schedules: identical result.
    const make = (deliverySeed: number) => {
      const author = [new Doc("a"), new Doc("b"), new Doc("c")];
      const log: Op[] = [];
      const R = rng(77);
      for (let i = 0; i < 120; i++) {
        const d = author[R.int(3)]!;
        if (d.length > 0 && R.chance(0.3)) d.delete(R.int(d.length), 1);
        else d.insert(R.int(d.length + 1), R.pick(ALPHABET));
        log.push(...d.takeUnsent());
        if (R.chance(0.3)) for (const o of author) if (o !== d) o.applyRemote(log.slice(-4)); // partial syncing
      }
      const R2 = rng(deliverySeed);
      const fresh = new Doc("z");
      const shuffled = [...log].sort(() => R2.next() - 0.5);
      fresh.applyRemote(shuffled);
      return fresh;
    };
    const a = make(1);
    assert.equal(a.pendingOps, 0);
    for (const s of [2, 3, 4, 5]) assert.equal(make(s).text, a.text);
  });
});

describe("intent preservation", () => {
  it("concurrent inserts at the same position are ordered identically everywhere", () => {
    const a = new Doc("a");
    const b = new Doc("b");
    a.insert(0, "X");
    b.applyRemote(a.takeUnsent());
    a.insert(1, "1");
    b.insert(1, "2");
    const oa = a.takeUnsent();
    const ob = b.takeUnsent();
    a.applyRemote(ob);
    b.applyRemote(oa);
    assert.equal(a.text, b.text);
    assert.equal(a.text.length, 3);
  });

  it("two people typing words at the same spot do not interleave their letters", () => {
    for (let seed = 0; seed < 50; seed++) {
      const R = rng(seed);
      const a = new Doc("a");
      const b = new Doc("b");
      a.insert(0, "[]");
      b.applyRemote(a.takeUnsent());
      const wa = "alpha".split("");
      const wb = "BRAVO".split("");
      let ia = 1;
      let ib = 1;
      while (wa.length || wb.length) {
        if (wa.length && (!wb.length || R.chance(0.5))) a.insert(ia++, wa.shift()!);
        else b.insert(ib++, wb.shift()!);
      }
      const oa = a.takeUnsent();
      const ob = b.takeUnsent();
      a.applyRemote(ob);
      b.applyRemote(oa);
      assert.equal(a.text, b.text);
      assert.match(a.text, /^\[(alphaBRAVO|BRAVOalpha)\]$/, `seed ${seed}: ${a.text}`);
    }
  });

  it("a delete never removes text it did not see", () => {
    const a = new Doc("a");
    const b = new Doc("b");
    a.insert(0, "hello world");
    b.applyRemote(a.takeUnsent());
    a.delete(5, 6); // a removes " world"
    b.insert(11, "!!!"); // b concurrently appends
    const oa = a.takeUnsent();
    const ob = b.takeUnsent();
    a.applyRemote(ob);
    b.applyRemote(oa);
    assert.equal(a.text, "hello!!!");
    assert.equal(b.text, "hello!!!");
  });

  it("deleting the same text twice is harmless", () => {
    const a = new Doc("a");
    const b = new Doc("b");
    a.insert(0, "abcdef");
    b.applyRemote(a.takeUnsent());
    a.delete(1, 3);
    b.delete(2, 3);
    const oa = a.takeUnsent();
    const ob = b.takeUnsent();
    a.applyRemote(ob);
    b.applyRemote(oa);
    assert.equal(a.text, b.text);
    assert.equal(a.text, "af");
  });

  it("the last concurrent write to a field wins everywhere", () => {
    const a = new Doc("a");
    const b = new Doc("b");
    a.set("title", "from a");
    b.set("title", "from b");
    const oa = a.takeUnsent();
    const ob = b.takeUnsent();
    a.applyRemote(ob);
    b.applyRemote(oa);
    assert.equal(a.get("title"), b.get("title"));
  });
});

describe("delivery guarantees", () => {
  it("duplicate ops are ignored", () => {
    const a = new Doc("a");
    const b = new Doc("b");
    a.insert(0, "hi");
    const ops = a.takeUnsent();
    b.applyRemote(ops);
    b.applyRemote(ops);
    b.applyRemote(ops);
    assert.equal(b.text, "hi");
  });

  it("an op that arrives before its anchor waits, then applies", () => {
    const a = new Doc("a");
    const b = new Doc("b");
    const c = new Doc("c");
    a.insert(0, "base");
    const first = a.takeUnsent();
    b.applyRemote(first);
    b.insert(4, "+b");
    const second = b.takeUnsent();
    c.applyRemote(second); // depends on a's text, which c has not seen
    assert.equal(c.text, "");
    assert.equal(c.pendingOps, 1);
    c.applyRemote(first);
    assert.equal(c.text, "base+b");
    assert.equal(c.pendingOps, 0);
  });

  it("a gap in a replica's sequence parks later ops until it is filled", () => {
    const a = new Doc("a");
    const b = new Doc("b");
    a.insert(0, "1");
    const o1 = a.takeUnsent();
    a.delete(0, 1);
    const o2 = a.takeUnsent();
    a.insert(0, "3");
    const o3 = a.takeUnsent();
    b.applyRemote(o3);
    b.applyRemote(o2);
    assert.equal(b.text, "");
    b.applyRemote(o1);
    assert.equal(b.text, "3");
  });

  it("refuses to buffer without bound", () => {
    const b = new Doc("b", { maxPending: 5 });
    const a = new Doc("a");
    a.insert(0, "x");
    a.takeUnsent();
    const ops: Op[] = [];
    for (let i = 0; i < 10; i++) {
      a.insert(a.length, "y");
      ops.push(...a.takeUnsent());
    }
    assert.throws(() => b.applyRemote(ops.slice(1)), /too many ops/);
  });
});
