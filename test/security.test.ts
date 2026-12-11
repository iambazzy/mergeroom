import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { WebSocket } from "ws";
import { mintToken, verifyToken } from "../src/server/auth.ts";
import { harness, online, until } from "./harness.ts";
import type { Harness } from "./harness.ts";

const open: Harness[] = [];
async function start(...args: Parameters<typeof harness>): Promise<Harness> {
  const h = await harness(...args);
  open.push(h);
  return h;
}
after(async () => {
  for (const h of open) await h.stop();
});

/** A bare WebSocket that speaks the protocol by hand, so tests can misbehave on purpose. */
function raw(url: string) {
  const ws = new WebSocket(url);
  const inbox: Record<string, unknown>[] = [];
  let closed: number | null = null;
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  ws.on("close", (code) => (closed = code));
  return {
    ws,
    inbox,
    open: () => until(() => ws.readyState === 1, "socket open"),
    send: (m: unknown) => ws.send(typeof m === "string" ? m : JSON.stringify(m)),
    hello: (replica: string, extra: object = {}) => ws.send(JSON.stringify({ type: "hello", v: 1, replica, name: "raw", color: "#000000", vv: {}, ...extra })),
    get closed() {
      return closed;
    },
    errorCode: () => inbox.find((m) => m.type === "error")?.code,
    until: (fn: () => boolean) => until(fn, "raw condition"),
  };
}

const ins = (r: string, q: number, c: number, a: [string, number] | null, s: string) => ({ t: "i", r, q, c, a, s });

describe("malicious or broken clients", () => {
  it("is not hurt by garbage, and other clients carry on", async () => {
    const h = await start();
    const good = h.client("s1");
    await online(good);
    good.insert(0, "safe text");

    const bad = raw(h.url("s1"));
    await bad.open();
    bad.send("this is not json");
    await bad.until(() => bad.closed !== null);
    assert.equal(bad.errorCode(), "bad_message");

    const bad2 = raw(h.url("s1"));
    await bad2.open();
    bad2.send({ type: "ops", ops: [] }); // ops before hello
    await bad2.until(() => bad2.closed !== null);

    await good.settled();
    assert.equal(good.doc.text, "safe text");
    const text = await (await fetch(`http://127.0.0.1:${h.port}/api/rooms/s1/text`)).text();
    assert.equal(text, "safe text");
  });

  const cases: [string, (r: string) => unknown, string][] = [
    ["op claiming to be another replica", () => ins("someone-else", 1, 1, null, "x"), "bad_replica"],
    ["sequence gap", (r) => ins(r, 5, 1, null, "x"), "seq_gap"],
    ["anchor that does not exist", (r) => ins(r, 1, 1, ["ghost", 99], "x"), "bad_anchor"],
    ["empty insert", (r) => ins(r, 1, 1, null, ""), "bad_op"],
    ["non-integer counter", (r) => ins(r, 1, 1.5, null, "x"), "bad_op"],
    ["negative sequence", (r) => ins(r, -1, 1, null, "x"), "bad_op"],
    ["unknown op type", (r) => ({ t: "z", r, q: 1, c: 1 }), "bad_op"],
    ["delete of unknown characters", (r) => ({ t: "d", r, q: 1, c: 1, x: [["ghost", 1, 3]] }), "bad_anchor"],
    ["replica id with path characters", () => ins("../etc", 1, 1, null, "x"), "bad_op"],
    ["insert over the size limit", (r) => ins(r, 1, 1, null, "x".repeat(1_000_001)), "bad_op"],
    ["op as a string", () => "nope", "bad_op"],
  ];
  for (const [name, make, code] of cases) {
    it(`rejects ${name}`, async () => {
      const h = await start();
      const c = raw(h.url("s2"));
      await c.open();
      c.hello("evil1");
      await c.until(() => c.inbox.some((m) => m.type === "welcome"));
      c.send({ type: "ops", ops: [make("evil1")] });
      await c.until(() => c.closed !== null);
      assert.equal(c.errorCode(), code);
      const text = await (await fetch(`http://127.0.0.1:${h.port}/api/rooms/s2/text`)).text();
      assert.equal(text, "", "nothing from the rejected op reached the document");
    });
  }

  it("does not let a client reuse a character id", async () => {
    const h = await start();
    const c = raw(h.url("s3"));
    await c.open();
    c.hello("evil2");
    await c.until(() => c.inbox.some((m) => m.type === "welcome"));
    c.send({ type: "ops", ops: [ins("evil2", 1, 5, null, "abc")] });
    await c.until(() => c.inbox.some((m) => m.type === "ack"));
    c.send({ type: "ops", ops: [ins("evil2", 2, 6, null, "zzz")] }); // counters 6.. were already used by "abc"
    await c.until(() => c.closed !== null);
    assert.equal(c.errorCode(), "bad_counter");
    assert.equal(await (await fetch(`http://127.0.0.1:${h.port}/api/rooms/s3/text`)).text(), "abc");
  });

  it("acknowledges and applies the valid ops before a bad one in the same batch", async () => {
    const h = await start();
    const watcher = h.client("s4");
    await online(watcher);
    const c = raw(h.url("s4"));
    await c.open();
    c.hello("evil3");
    await c.until(() => c.inbox.some((m) => m.type === "welcome"));
    c.send({ type: "ops", ops: [ins("evil3", 1, 1, null, "good"), ins("evil3", 3, 9, null, "gap")] });
    await c.until(() => c.closed !== null);
    await until(() => watcher.doc.text === "good", "the valid op to be broadcast");
  });

  it("rate-limits a flood", async () => {
    const h = await start({ config: { opsPerSecond: 20, store: { fsync: false, keyframeEvery: 2000, commitDelayMs: 0 } } });
    const c = raw(h.url("s5"));
    await c.open();
    c.hello("flood");
    await c.until(() => c.inbox.some((m) => m.type === "welcome"));
    for (let i = 1; i <= 200; i++) c.send({ type: "ops", ops: [ins("flood", i, i, i === 1 ? null : ["flood", i - 1], "x")] });
    await c.until(() => c.closed !== null);
    assert.equal(c.errorCode(), "rate_limited");
  });

  it("enforces the document size limit", async () => {
    const h = await start({ config: { maxDocChars: 50, store: { fsync: false, keyframeEvery: 2000, commitDelayMs: 0 } } });
    const a = raw(h.url("s6"));
    await a.open();
    a.hello("big1");
    await a.until(() => a.inbox.some((m) => m.type === "welcome"));
    a.send({ type: "ops", ops: [ins("big1", 1, 1, null, "x".repeat(40))] });
    await a.until(() => a.inbox.some((m) => m.type === "ack"));
    a.send({ type: "ops", ops: [ins("big1", 2, 41, ["big1", 40], "y".repeat(20))] });
    await a.until(() => a.closed !== null);
    assert.equal(a.errorCode(), "doc_too_large");
  });

  it("refuses a second connection with the same replica id by replacing the old one", async () => {
    const h = await start();
    const c1 = raw(h.url("s7"));
    await c1.open();
    c1.hello("dup");
    await c1.until(() => c1.inbox.some((m) => m.type === "welcome"));
    const c2 = raw(h.url("s7"));
    await c2.open();
    c2.hello("dup");
    await c1.until(() => c1.closed === 4001);
    await c2.until(() => c2.inbox.some((m) => m.type === "welcome"));
  });

  it("closes connections that never say hello", async () => {
    const h = await start();
    const c = raw(h.url("s8"));
    await c.open();
    c.send({ type: "ping", t: 1 });
    await c.until(() => c.closed !== null);
  });

  it("rejects bad room ids and path traversal over HTTP", async () => {
    const h = await start({ publicDir: process.cwd() + "/public" });
    for (const path of ["/api/rooms/..%2F..%2Fetc", "/..%2f..%2fetc/passwd", "/api/rooms/a b"]) {
      const res = await fetch(`http://127.0.0.1:${h.port}${path}`);
      assert.ok([400, 403, 404].includes(res.status), `${path} -> ${res.status}`);
    }
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws/..%2Fevil`);
    await new Promise<void>((resolve) => {
      ws.on("error", () => resolve());
      ws.on("close", () => resolve());
    });
  });
});

describe("tokens and roles", () => {
  const secret = "test-secret";

  it("signs and verifies tokens", () => {
    const t = mintToken(secret, { room: "r", role: "write", exp: Math.floor(Date.now() / 1000) + 60 });
    assert.equal(verifyToken(secret, t, "r")?.role, "write");
    assert.equal(verifyToken(secret, t, "other-room"), null);
    assert.equal(verifyToken("wrong", t, "r"), null);
    assert.equal(verifyToken(secret, t.slice(0, -2) + "xx", "r"), null);
    assert.equal(verifyToken(secret, undefined, "r"), null);
    const old = mintToken(secret, { room: "r", role: "write", exp: Math.floor(Date.now() / 1000) - 1 });
    assert.equal(verifyToken(secret, old, "r"), null);
    // Tampering with the payload (read -> write) must invalidate the signature.
    const read = mintToken(secret, { room: "r", role: "read", exp: Math.floor(Date.now() / 1000) + 60 }).split(".");
    const forged = Buffer.from(JSON.stringify({ room: "r", role: "write", exp: 9e9 })).toString("base64url");
    assert.equal(verifyToken(secret, `mr1.${forged}.${read[2]}`, "r"), null);
  });

  it("requires a valid token to join", async () => {
    const h = await start({ secret });
    const none = h.client("a1", { startOffline: false });
    const errors: string[] = [];
    none.on("error", (e) => errors.push(e.code));
    await until(() => errors.includes("unauthorized"), "unauthorized error");
    assert.equal(none.online, false);

    const token = mintToken(secret, { room: "a1", role: "write", exp: Math.floor(Date.now() / 1000) + 60 });
    const ok = h.client("a1", { token });
    await online(ok);
    ok.insert(0, "authorized");
    await ok.settled();
  });

  it("a read-only token can watch but never change the document", async () => {
    const h = await start({ secret });
    const exp = Math.floor(Date.now() / 1000) + 60;
    const writer = h.client("a2", { token: mintToken(secret, { room: "a2", role: "write", exp }) });
    const viewer = h.client("a2", { token: mintToken(secret, { room: "a2", role: "read", exp }) });
    await online(writer, viewer);
    writer.insert(0, "visible to viewers");
    await until(() => viewer.doc.text === "visible to viewers");
    assert.equal(viewer.role, "read");

    // Even a hand-written op from a read-only connection is refused by the server.
    const c = raw(h.url("a2"));
    await c.open();
    c.hello("sneaky", { token: mintToken(secret, { room: "a2", role: "read", exp }) });
    await c.until(() => c.inbox.some((m) => m.type === "welcome"));
    c.send({ type: "ops", ops: [ins("sneaky", 1, 1000, null, "hacked")] });
    await c.until(() => c.closed !== null);
    assert.equal(c.errorCode(), "forbidden");
    assert.equal(writer.doc.text, "visible to viewers");
  });

  it("the API enforces tokens and mints share links only for writers", async () => {
    const h = await start({ secret });
    const base = `http://127.0.0.1:${h.port}`;
    const exp = Math.floor(Date.now() / 1000) + 60;
    const write = mintToken(secret, { room: "a3", role: "write", exp });
    const read = mintToken(secret, { room: "a3", role: "read", exp });
    assert.equal((await fetch(`${base}/api/rooms/a3/text`)).status, 401);
    assert.equal((await fetch(`${base}/api/rooms/a3/text`, { headers: { Authorization: `Bearer ${read}` } })).status, 200);
    const mint = (tok: string) =>
      fetch(`${base}/api/rooms/a3/share`, { method: "POST", headers: { Authorization: `Bearer ${tok}` }, body: JSON.stringify({ role: "read", ttl: "1h" }) });
    assert.equal((await mint(read)).status, 401);
    const res = await mint(write);
    assert.equal(res.status, 200);
    const { token } = (await res.json()) as { token: string };
    assert.equal(verifyToken(secret, token, "a3")?.role, "read");
  });
});

describe("static files", () => {
  it("serves from a publicDir given with a trailing slash", async () => {
    const h = await harness({ publicDir: process.cwd() + "/public/" });
    try {
      const r = await fetch(`http://127.0.0.1:${h.port}/app.js`);
      assert.equal(r.status, 200);
    } finally {
      await h.stop();
    }
  });
});
