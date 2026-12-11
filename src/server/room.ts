/**
 * One live document room.
 *
 * Pipeline for an incoming op (all synchronous up to the disk write):
 *   validate -> check it is the sender's next sequence number -> check its anchors exist ->
 *   apply to the server's replica -> append to the write-ahead log
 * and then, once the group commit has reached disk:
 *   broadcast to the other peers -> ack the sender.
 *
 * The consequence in "strict" durability mode: no client ever holds an op that is not on disk, and
 * an acked op survives a crash. If the server dies mid-commit, the sender was never acked, so it
 * resends from its outbox after reconnecting and the op is applied exactly once.
 */

import { Doc } from "../core/doc.ts";
import type { Op, Selection, Snapshot } from "../core/types.ts";
import { DEFAULT_LIMITS, ProtocolError, validateOp } from "../core/validate.ts";
import type { OpLimits } from "../core/validate.ts";
import { PROTOCOL_VERSION } from "../protocol.ts";
import type { ClientMessage, PeerInfo, Role, ServerMessage } from "../protocol.ts";
import type { Metrics } from "./metrics.ts";
import { RoomStore } from "./store.ts";
import type { StoreOptions } from "./store.ts";

export type Durability = "strict" | "relaxed";

export interface RoomConfig {
  /** strict: peers see an op only after it is on disk. relaxed: peers see it immediately. */
  durability: Durability;
  store: StoreOptions;
  limits: OpLimits;
  maxDocChars: number;
  /** Ops kept in memory for cheap resume; older gaps are served with a snapshot. */
  windowOps: number;
  /** Ops per second a single connection may send (burst = 2x). */
  opsPerSecond: number;
  /** Close a connection whose send buffer exceeds this many bytes. */
  maxBufferedBytes: number;
}

export const DEFAULT_CONFIG: RoomConfig = {
  durability: "strict",
  store: { fsync: true, keyframeEvery: 2000, commitDelayMs: 0 },
  limits: DEFAULT_LIMITS,
  maxDocChars: 5_000_000,
  windowOps: 20_000,
  opsPerSecond: 2_000,
  maxBufferedBytes: 8 << 20,
};

/** What the room needs from a connection. The WebSocket layer and the tests both implement it. */
export interface Peer {
  readonly id: string;
  name: string;
  color: string;
  role: Role;
  sel: Selection | null;
  send(msg: ServerMessage): void;
  close(code: number, reason: string): void;
  /** Bytes queued to send but not yet written to the socket. */
  buffered(): number;
}

export interface RoomStats {
  id: string;
  chars: number;
  items: number;
  ops: number;
  peers: number;
  title: string | null;
}

const COLOR = /^#[0-9a-fA-F]{6}$/;

interface Bucket {
  tokens: number;
  at: number;
}

export class Room {
  readonly id: string;
  readonly doc: Doc;
  readonly store: RoomStore;
  readonly peers = new Map<string, Peer>();
  closed = false;
  onEmpty: (() => void) | null = null;

  private readonly cfg: RoomConfig;
  private readonly metrics: Metrics;
  private window: Op[] = [];
  /** replica -> highest seq that has fallen out of the window. */
  private floor = new Map<string, number>();
  /** replica -> highest Lamport counter used, so a client cannot reuse an id. */
  private maxCounter = new Map<string, number>();
  private buckets = new WeakMap<Peer, Bucket>();
  private presenceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private constructor(id: string, doc: Doc, store: RoomStore, cfg: RoomConfig, metrics: Metrics) {
    this.id = id;
    this.doc = doc;
    this.store = store;
    this.cfg = cfg;
    this.metrics = metrics;
  }

  static async open(id: string, dir: string, cfg: RoomConfig, metrics: Metrics): Promise<Room> {
    const replayed: Op[] = [];
    const counters = new Map<string, number>();
    const { store, doc } = await RoomStore.open(dir, cfg.store, "~server", { patches: false }, metrics, (op) => {
      replayed.push(op);
      const top = op.c + (op.t === "i" ? [...op.s].length : 1) - 1;
      counters.set(op.r, Math.max(counters.get(op.r) ?? 0, top));
    });
    const room = new Room(id, doc, store, cfg, metrics);
    room.window = replayed;
    for (const [r, q] of doc.vv) {
      const first = replayed.find((o) => o.r === r);
      room.floor.set(r, first ? first.q - 1 : q);
    }
    // The highest counter each replica ever used: from the replayed tail and from the document
    // itself. A client may never reuse a character id, even after the server restarts.
    for (const [name, c, content, deleted] of doc.snapshot().runs) {
      const top = c + (deleted ? (content as number) : [...(content as string)].length) - 1;
      counters.set(name, Math.max(counters.get(name) ?? 0, top));
    }
    for (const [r, top] of counters) room.maxCounter.set(r, top);
    return room;
  }

  // ---- joining -------------------------------------------------------------------------------

  async join(peer: Peer, hello: Extract<ClientMessage, { type: "hello" }>): Promise<void> {
    const vv = sanitizeVv(hello.vv);
    // Strict mode: only hand out state that is already on disk.
    for (let i = 0; this.cfg.durability === "strict" && this.store.dirty && i < 8; i++) await this.store.durable();
    if (this.closed) throw new ProtocolError("room is closing", "room_closed");

    const existing = this.peers.get(peer.id);
    if (existing) {
      existing.close(4001, "replaced by a newer connection");
      this.dropPeer(existing);
    }

    const { ops, snapshot } = this.catchUp(vv);
    this.peers.set(peer.id, peer);
    this.metrics.inc("joins_total");
    peer.send({
      type: "welcome",
      v: PROTOCOL_VERSION,
      room: this.id,
      role: peer.role,
      serverVv: this.doc.versionVector(),
      ...(snapshot ? { snapshot } : { ops }),
      peers: [...this.peers.values()].filter((p) => p !== peer).map(info),
    });
  }

  private catchUp(vv: Record<string, number>): { ops?: Op[]; snapshot?: Snapshot } {
    const fresh = Object.keys(vv).length === 0;
    if (!fresh) {
      let covered = true;
      for (const [r, have] of this.doc.vv) {
        const theirs = vv[r] ?? 0;
        if (theirs < have && theirs < (this.floor.get(r) ?? 0)) covered = false;
      }
      if (covered) {
        const ops = this.window.filter((op) => op.q > (vv[op.r] ?? 0));
        if (ops.length <= 5000) return { ops };
      }
    }
    return { snapshot: this.doc.snapshot() };
  }

  leave(peer: Peer): void {
    if (this.peers.get(peer.id) !== peer) return;
    this.dropPeer(peer);
    if (this.peers.size === 0) this.onEmpty?.();
  }

  private dropPeer(peer: Peer): void {
    this.peers.delete(peer.id);
    clearTimeout(this.presenceTimers.get(peer.id));
    this.presenceTimers.delete(peer.id);
    this.broadcast({ type: "peer_left", id: peer.id }, peer);
  }

  // ---- messages ------------------------------------------------------------------------------

  receive(peer: Peer, msg: ClientMessage): void {
    switch (msg.type) {
      case "ops":
        return this.handleOps(peer, msg.ops);
      case "presence":
        return this.handlePresence(peer, msg.sel);
      case "ping":
        peer.send({ type: "pong", t: Number(msg.t) || 0 });
        return;
      default:
        throw new ProtocolError("unexpected message", "bad_message");
    }
  }

  private handleOps(peer: Peer, raw: unknown[]): void {
    if (peer.role !== "write") throw new ProtocolError("this link is read-only", "forbidden");
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 5000) throw new ProtocolError("bad ops batch");
    this.takeTokens(peer, raw.length);

    const accepted: Op[] = [];
    let failure: unknown = null;
    try {
      for (const item of raw) {
        const op = validateOp(item, this.cfg.limits);
        if (op.r !== peer.id) throw new ProtocolError("op does not belong to this connection", "bad_replica");
        const have = this.doc.vv.get(op.r) ?? 0;
        if (op.q <= have) continue; // a resend of something already applied
        if (op.q !== have + 1) throw new ProtocolError(`sequence gap: have ${have}, got ${op.q}`, "seq_gap");
        if (!this.doc.isReady(op)) throw new ProtocolError("op refers to unknown text", "bad_anchor");
        if (op.c <= (this.maxCounter.get(op.r) ?? 0) || op.c - this.doc.clock > 2 ** 30)
          throw new ProtocolError("counter is not increasing", "bad_counter");
        if (op.t === "i" && this.doc.length + op.s.length > this.cfg.maxDocChars)
          throw new ProtocolError("document size limit reached", "doc_too_large");
        this.doc.applyRemote([op]);
        this.maxCounter.set(op.r, op.c + (op.t === "i" ? [...op.s].length : 1) - 1);
        this.remember(op);
        this.store.append(op);
        accepted.push(op);
      }
    } catch (err) {
      failure = err; // ops accepted before the bad one are real: still log, broadcast and ack them
    }
    this.metrics.inc("ops_applied_total", accepted.length);
    if (accepted.length > 0 && this.store.keyframeDue()) void this.store.keyframe(this.doc.snapshot());

    const acked = this.doc.vv.get(peer.id) ?? 0;
    const done = () => {
      if (accepted.length > 0 && this.cfg.durability === "strict") this.broadcast({ type: "ops", ops: accepted }, peer);
      if (!failure) peer.send({ type: "ack", q: acked });
    };
    if (accepted.length > 0 && this.cfg.durability === "relaxed") this.broadcast({ type: "ops", ops: accepted }, peer);
    this.store.durable().then(done, () => this.fail("storage failure"));
    if (failure) throw failure;
  }

  private remember(op: Op): void {
    this.window.push(op);
    if (this.window.length > this.cfg.windowOps * 2) {
      for (const dropped of this.window.splice(0, this.cfg.windowOps))
        this.floor.set(dropped.r, Math.max(this.floor.get(dropped.r) ?? 0, dropped.q));
    }
  }

  private takeTokens(peer: Peer, n: number): void {
    const now = performance.now();
    const cap = this.cfg.opsPerSecond * 2;
    const b = this.buckets.get(peer) ?? { tokens: cap, at: now };
    b.tokens = Math.min(cap, b.tokens + ((now - b.at) / 1000) * this.cfg.opsPerSecond);
    b.at = now;
    if (b.tokens < n) {
      this.metrics.inc("rate_limited_total");
      throw new ProtocolError("sending too fast", "rate_limited");
    }
    b.tokens -= n;
    this.buckets.set(peer, b);
  }

  private handlePresence(peer: Peer, raw: unknown): void {
    peer.sel = parseSelection(raw);
    if (this.presenceTimers.has(peer.id)) return; // coalesce: send only the latest state
    this.presenceTimers.set(
      peer.id,
      setTimeout(() => {
        this.presenceTimers.delete(peer.id);
        if (this.peers.get(peer.id) === peer) this.broadcast({ type: "presence", ...info(peer) }, peer, true);
      }, 40),
    );
  }

  private broadcast(msg: ServerMessage, except?: Peer, lossy = false): void {
    for (const p of this.peers.values()) {
      if (p === except) continue;
      const queued = p.buffered();
      if (queued > this.cfg.maxBufferedBytes) {
        // A consumer that cannot keep up is cut loose; it resyncs from its version vector.
        this.metrics.inc("slow_consumers_dropped_total");
        p.close(1013, "too slow");
        continue;
      }
      if (lossy && queued > 256 * 1024) continue; // presence is disposable under pressure
      p.send(msg);
    }
  }

  private fail(reason: string): void {
    this.closed = true;
    for (const p of [...this.peers.values()]) p.close(1011, reason);
    this.peers.clear();
    this.onEmpty?.();
  }

  // ---- inspection and shutdown ---------------------------------------------------------------

  stats(): RoomStats {
    const title = this.doc.get("title");
    return {
      id: this.id,
      chars: this.doc.length,
      items: this.doc.itemCount,
      ops: this.store.n,
      peers: this.peers.size,
      title: typeof title === "string" ? title : null,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.presenceTimers.values()) clearTimeout(t);
    for (const p of [...this.peers.values()]) p.close(1001, "server shutting down");
    this.peers.clear();
    await this.store.durable().catch(() => undefined);
    if (this.store.n > this.store.lastKeyframe) await this.store.keyframe(this.doc.snapshot()).catch(() => undefined);
    await this.store.close();
  }
}

function info(p: Peer): PeerInfo {
  return { id: p.id, name: p.name, color: p.color, sel: p.sel };
}

function sanitizeVv(vv: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof vv !== "object" || vv === null) return out;
  const entries = Object.entries(vv as Record<string, unknown>);
  if (entries.length > 10_000) throw new ProtocolError("version vector too large");
  for (const [k, v] of entries) if (typeof v === "number" && Number.isInteger(v) && v >= 0) out[k] = v;
  return out;
}

function parseAnchor(x: unknown): [string, number] | null | undefined {
  if (x === null) return null;
  if (Array.isArray(x) && x.length === 2 && typeof x[0] === "string" && x[0].length <= 64 && Number.isInteger(x[1]))
    return [x[0], x[1] as number];
  return undefined;
}

function parseSelection(raw: unknown): Selection | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object") throw new ProtocolError("bad selection");
  const { anchor, head } = raw as { anchor: unknown; head: unknown };
  const a = parseAnchor(anchor);
  const h = parseAnchor(head);
  if (a === undefined || h === undefined) throw new ProtocolError("bad selection");
  return { anchor: a, head: h };
}

export function validateIdentity(name: unknown, color: unknown): { name: string; color: string } {
  const n = typeof name === "string" ? name.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40) : "";
  return { name: n || "Anonymous", color: typeof color === "string" && COLOR.test(color) ? color : "#2563eb" };
}
