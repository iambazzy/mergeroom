import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { harness, online, until } from "./harness.ts";
import type { Harness } from "./harness.ts";
import { rng } from "./helpers.ts";

const open: Harness[] = [];
async function start(...args: Parameters<typeof harness>): Promise<Harness> {
  const h = await harness(...args);
  open.push(h);
  return h;
}
after(async () => {
  for (const h of open) await h.stop();
});

describe("sync through the server", () => {
  it("two clients see each other's edits and the server acks them as durable", async () => {
    const h = await start();
    const a = h.client("t1");
    const b = h.client("t1");
    await online(a, b);
    a.insert(0, "hello ");
    await until(() => b.doc.text === "hello ", "b to receive a's text");
    b.insert(6, "world");
    await until(() => a.doc.text === "hello world", "a to receive b's text");
    await a.settled();
    await b.settled();
    assert.equal(a.unacked, 0);
    assert.equal((await (await fetch(`http://127.0.0.1:${h.port}/api/rooms/t1/text`)).text()), "hello world");
  });

  it("a client that joins late gets the whole document", async () => {
    const h = await start();
    const a = h.client("t2");
    await online(a);
    a.insert(0, "already here");
    await a.settled();
    const late = h.client("t2");
    await online(late);
    assert.equal(late.doc.text, "already here");
    assert.equal(late.stats.snapshots, 1);
  });

  it("concurrent edits at the same spot converge", async () => {
    const h = await start();
    const a = h.client("t3");
    const b = h.client("t3");
    await online(a, b);
    a.insert(0, "start|");
    await until(() => b.doc.text === "start|");
    a.insert(6, "from-a");
    b.insert(6, "from-b");
    await until(() => a.doc.text.length === 18 && a.doc.text === b.doc.text, "convergence");
  });

  it("document title is a synced field", async () => {
    const h = await start();
    const a = h.client("t4");
    const b = h.client("t4");
    await online(a, b);
    a.setTitle("Quarterly plan");
    await until(() => b.doc.get("title") === "Quarterly plan");
  });

  it("carets survive concurrent edits", async () => {
    const h = await start();
    const a = h.client("t5", { name: "Ada" });
    const b = h.client("t5", { name: "Bob" });
    await online(a, b);
    a.insert(0, "hello world");
    await until(() => b.doc.text === "hello world");
    a.setSelection(5, 5); // after "hello"
    await until(() => b.peers.get(a.replica)?.sel != null, "presence");
    assert.deepEqual(b.resolve(b.peers.get(a.replica)!), { anchor: 5, head: 5 });
    b.insert(0, ">>> "); // shifts the text under a's caret
    await until(() => a.doc.text === ">>> hello world");
    a.setSelection(a.doc.resolve(a.doc.anchorAt(9))!, 9);
    await until(() => b.resolve(b.peers.get(a.replica)!)?.head === 9, "caret re-resolved");
  });

  it("peers are told when someone leaves", async () => {
    const h = await start();
    const a = h.client("t6");
    const b = h.client("t6");
    await online(a, b);
    a.setSelection(0, 0);
    await until(() => b.peers.has(a.replica));
    a.destroy();
    await until(() => !b.peers.has(a.replica), "peer_left");
  });
});

describe("offline and reconnect", () => {
  it("offline edits on both sides merge when the connection returns", async () => {
    const h = await start();
    const a = h.client("o1");
    const b = h.client("o1");
    await online(a, b);
    a.insert(0, "shared line\n");
    await until(() => b.doc.text === "shared line\n");

    a.goOffline();
    b.goOffline();
    a.insert(a.doc.length, "A was offline\n");
    b.insert(b.doc.length, "B was offline\n");
    a.insert(0, "# ");
    assert.equal(a.unacked > 0, true);

    a.goOnline();
    b.goOnline();
    await until(() => a.doc.text === b.doc.text && a.doc.text.includes("A was offline") && a.doc.text.includes("B was offline"), "merge");
    await a.settled();
    await b.settled();
    assert.ok(a.doc.text.startsWith("# shared line"));
  });

  it("resumes with only the missing ops, not a snapshot", async () => {
    const h = await start();
    const a = h.client("o2");
    const b = h.client("o2");
    await online(a, b);
    a.insert(0, "one ");
    await until(() => b.doc.text === "one ");
    b.goOffline();
    a.insert(4, "two ");
    a.insert(8, "three");
    await a.settled();
    b.goOnline();
    await until(() => b.doc.text === "one two three");
    assert.equal(b.stats.snapshots, 1, "only the initial join used a snapshot");
  });

  it("a client far behind is brought up with a snapshot and keeps its own offline edits", async () => {
    const h = await start({ config: { windowOps: 5, store: { fsync: false, keyframeEvery: 2000, commitDelayMs: 0 } } });
    const a = h.client("o3");
    const b = h.client("o3");
    await online(a, b);
    a.insert(0, "base ");
    await until(() => b.doc.text === "base ");
    b.goOffline();
    b.insert(b.doc.length, "[b offline]");
    for (let i = 0; i < 40; i++) {
      a.insert(a.doc.length, String(i % 10));
      await new Promise((r) => setTimeout(r, 2)); // separate ops, so the window overflows
    }
    await a.settled();
    b.goOnline();
    await until(() => a.doc.text === b.doc.text && a.doc.text.includes("[b offline]"), "snapshot resync");
    assert.equal(b.stats.snapshots, 2);
  });

  it("recovers by itself when the server restarts", async () => {
    const h = await start({ config: { store: { fsync: true, keyframeEvery: 2000, commitDelayMs: 0 } } });
    const a = h.client("o4");
    await online(a);
    a.insert(0, "before restart ");
    await a.settled();
    await h.restart();
    await until(() => a.online, "reconnect");
    a.insert(a.doc.length, "after restart");
    await a.settled();
    const b = h.client("o4");
    await online(b);
    assert.equal(b.doc.text, "before restart after restart");
  });

  it("converges even when incoming ops are delayed, reordered and duplicated", async () => {
    const h = await start();
    const chaos = { maxDelayMs: 60, duplicateRate: 0.3 };
    const cs = [h.client("o5", { chaos }), h.client("o5", { chaos }), h.client("o5")];
    await online(...cs);
    const R = rng(3);
    for (let i = 0; i < 150; i++) {
      const c = cs[R.int(cs.length)]!;
      if (c.doc.length > 5 && R.chance(0.3)) c.delete(R.int(c.doc.length - 3), 1 + R.int(2));
      else c.insert(R.int(c.doc.length + 1), R.pick(["a", "bc", " ", "xyz", "é"]));
      if (i % 10 === 0) await new Promise((r) => setTimeout(r, 5));
    }
    await Promise.all(cs.map((c) => c.settled()));
    await until(() => cs.every((c) => c.doc.text === cs[0]!.doc.text && c.doc.pendingOps === 0), "all replicas equal");
    const server = await (await fetch(`http://127.0.0.1:${h.port}/api/rooms/o5/text`)).text();
    assert.equal(cs[0]!.doc.text, server);
    assert.ok(cs[0]!.stats.duplicates + cs[1]!.stats.duplicates > 0, "chaos actually duplicated ops");
  });

  it("six clients with random edits and random disconnects all end up identical", async () => {
    const h = await start();
    const cs = Array.from({ length: 6 }, () => h.client("o6"));
    await online(...cs);
    const R = rng(99);
    for (let i = 0; i < 400; i++) {
      const c = cs[R.int(cs.length)]!;
      const roll = R.next();
      if (roll < 0.04) c.goOffline();
      else if (roll < 0.12) c.goOnline();
      else if (c.doc.length > 4 && roll < 0.4) {
        const at = R.int(c.doc.length - 1);
        c.delete(at, Math.min(1 + R.int(3), c.doc.length - at));
      }
      else c.insert(R.int(c.doc.length + 1), R.pick(["a", "b", "cd", "\n", "😀", "end "]));
      if (i % 7 === 0) await new Promise((r) => setTimeout(r, 3));
    }
    for (const c of cs) c.goOnline();
    await Promise.all(cs.map((c) => c.settled(15000)));
    await until(() => cs.every((c) => c.doc.text === cs[0]!.doc.text), "convergence after chaos", 15000);
    const server = await (await fetch(`http://127.0.0.1:${h.port}/api/rooms/o6/text`)).text();
    assert.equal(cs[0]!.doc.text, server);
  });
});

describe("history API", () => {
  it("returns the document as it was at any earlier op", async () => {
    const h = await start();
    const a = h.client("h1");
    await online(a);
    const states: string[] = [""];
    for (const word of ["one ", "two ", "three ", "four"]) {
      a.insert(a.doc.length, word);
      await a.settled();
      states.push(a.doc.text);
    }
    a.delete(0, 4);
    await a.settled();
    states.push(a.doc.text);
    const base = `http://127.0.0.1:${h.port}/api/rooms/h1`;
    const now = (await (await fetch(`${base}/timeline`)).json()) as { ops: number };
    assert.equal(now.ops, 5);
    for (let n = 0; n <= 5; n++) {
      const got = (await (await fetch(`${base}/history?at=${n}`)).json()) as { n: number; text: string; ts: number };
      assert.equal(got.n, n);
      assert.equal(got.text, states[n], `at op ${n}`);
      if (n > 0) assert.ok(got.ts > 0);
    }
    assert.equal((await fetch(`${base}/history?at=-3`)).status, 400);
  });
});
