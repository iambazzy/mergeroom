/**
 * The sync client. It owns a Doc, keeps it connected to a room, and never loses an edit.
 *
 *   edit -> Doc (instant, local) -> outbox -> server -> ack -> outbox entry dropped
 *
 *  - Edits apply locally first, so typing never waits on the network.
 *  - Every op stays in the outbox until the server acks it as durable; on reconnect the unacked
 *    ones are sent again and the server de-duplicates them by sequence number.
 *  - On (re)connect the client sends its version vector and gets back exactly what it is missing,
 *    or a snapshot if it is new or far behind. Its own unacked ops are replayed on top.
 *  - "Offline" is just a connection that is not there: edits keep merging into the outbox and
 *    sync the moment the connection returns.
 */

import { Doc } from "../core/doc.ts";
import { diff } from "../core/diff.ts";
import type { Anchor, Change, Op, Patch, Selection } from "../core/types.ts";
import { PROTOCOL_VERSION } from "../protocol.ts";
import type { ClientMessage, PeerInfo, Role, ServerMessage } from "../protocol.ts";
import { Emitter } from "./emitter.ts";

export type Status = "connecting" | "online" | "reconnecting" | "offline";

export interface SyncOptions {
  /** e.g. ws://localhost:8787/ws/my-room */
  url: string;
  name: string;
  color: string;
  token?: string;
  replica?: string;
  /** Pass a WebSocket constructor where there is no global one. */
  WebSocket?: typeof WebSocket;
  /** Start disconnected (use goOnline() later). */
  startOffline?: boolean;
  /** Wait this long to batch edits into one message. */
  flushDelayMs?: number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  /** Fault injection for incoming ops: random delay and duplicates. Used by the demo and tests. */
  chaos?: { maxDelayMs: number; duplicateRate: number };
}

export interface PeerState extends PeerInfo {
  /** When we last heard from them. */
  seen: number;
}

interface Events {
  status: Status;
  /** Remote changes applied to the doc, as text patches. */
  remote: Change;
  peers: Map<string, PeerState>;
  error: { code: string; message: string; fatal: boolean };
  rtt: number;
  [key: string]: unknown;
}

export class SyncClient extends Emitter<Events> {
  readonly doc: Doc;
  readonly replica: string;
  status: Status = "connecting";
  role: Role = "write";
  peers = new Map<string, PeerState>();
  rtt = 0;
  stats = { opsSent: 0, opsReceived: 0, reconnects: 0, snapshots: 0, duplicates: 0 };

  private readonly opts: SyncOptions;
  private ws: WebSocket | null = null;
  private inflight: Op[] = [];
  private manualOffline: boolean;
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastPong = 0;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private presenceDirty = false;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private selection: Selection | null = null;
  private welcomed = false;
  private destroyed = false;

  constructor(opts: SyncOptions) {
    super();
    this.opts = opts;
    this.replica = opts.replica ?? randomId();
    this.doc = new Doc(this.replica);
    this.manualOffline = opts.startOffline ?? false;
    if (this.manualOffline) this.setStatus("offline");
    else this.open();
  }

  // ---- editing -------------------------------------------------------------------------------

  insert(index: number, text: string): void {
    this.doc.insert(index, text);
    this.touch();
  }

  delete(index: number, len: number): void {
    this.doc.delete(index, len);
    this.touch();
  }

  /** Replace the whole text with `next`, sending only the difference. */
  setText(next: string): void {
    if (this.doc.setText(next)) this.touch();
  }

  setTitle(title: string): void {
    this.doc.set("title", title);
    this.touch();
  }

  /** Edits not yet acknowledged as durable by the server (a measure of "unsynced work"). */
  get unacked(): number {
    return this.inflight.length + (this.doc.hasUnsent() ? 1 : 0);
  }

  // ---- presence ------------------------------------------------------------------------------

  setSelection(anchor: number, head: number): void {
    this.selection = { anchor: this.doc.anchorAt(anchor), head: this.doc.anchorAt(head) };
    this.presenceDirty = true;
    if (this.presenceTimer) return;
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      if (this.presenceDirty && this.online) {
        this.presenceDirty = false;
        this.send({ type: "presence", sel: this.selection });
      }
    }, 50);
  }

  /** Where a peer's selection is in the current text, if we have the characters it refers to. */
  resolve(peer: PeerInfo): { anchor: number; head: number } | null {
    if (!peer.sel) return null;
    const a = this.doc.resolve(peer.sel.anchor as Anchor);
    const h = this.doc.resolve(peer.sel.head as Anchor);
    return a === undefined || h === undefined ? null : { anchor: a, head: h };
  }

  /** Turn the incoming-ops fault injection on or off at runtime (used by the demo's chaos switch). */
  setChaos(chaos: SyncOptions["chaos"] | null): void {
    this.opts.chaos = chaos ?? undefined;
  }

  // ---- connection control --------------------------------------------------------------------

  get online(): boolean {
    return this.status === "online" && this.welcomed;
  }

  goOffline(): void {
    this.manualOffline = true;
    this.teardown();
    this.setStatus("offline");
  }

  goOnline(): void {
    if (!this.manualOffline) return;
    this.manualOffline = false;
    this.retries = 0;
    this.open();
  }

  destroy(): void {
    this.destroyed = true;
    this.teardown();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
  }

  /** Resolves when everything we have written has been acked as durable (or rejects on timeout). */
  async settled(timeoutMs = 10_000): Promise<void> {
    const t0 = Date.now();
    while (this.unacked > 0 || this.doc.pendingOps > 0) {
      if (Date.now() - t0 > timeoutMs) throw new Error(`not settled after ${timeoutMs} ms (${this.unacked} unacked)`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  private setStatus(s: Status): void {
    if (this.status === s) return;
    this.status = s;
    this.emit("status", s);
  }

  private open(): void {
    if (this.destroyed || this.manualOffline) return;
    this.setStatus(this.retries === 0 && this.stats.reconnects === 0 ? "connecting" : "reconnecting");
    const WS = this.opts.WebSocket ?? WebSocket;
    const ws = new WS(this.opts.url);
    this.ws = ws;
    this.welcomed = false;
    ws.onopen = () => {
      this.send({
        type: "hello",
        v: PROTOCOL_VERSION,
        replica: this.replica,
        name: this.opts.name,
        color: this.opts.color,
        vv: this.doc.versionVector(),
        ...(this.opts.token ? { token: this.opts.token } : {}),
      });
    };
    ws.onmessage = (ev) => {
      try {
        this.onMessage(JSON.parse(String(ev.data)) as ServerMessage);
      } catch (err) {
        this.emit("error", { code: "client", message: String(err), fatal: false });
        ws.close();
      }
    };
    // A refused connection fires "error" but, in some runtimes (Node's built-in WebSocket among
    // them), never "close". Both paths lead to the same place, and it must run exactly once.
    const lost = () => {
      if (this.ws !== ws) return;
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.ws = null;
      this.welcomed = false;
      this.stopPing();
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      if (this.destroyed || this.manualOffline) return;
      this.setStatus("reconnecting");
      this.scheduleReconnect();
    };
    this.connectTimer = setTimeout(lost, 10_000);
    ws.onclose = lost;
    ws.onerror = () => {
      if (ws.readyState !== 1) lost();
    };
  }

  private teardown(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.retryTimer = null;
    this.stopPing();
    const ws = this.ws;
    this.ws = null;
    this.welcomed = false;
    ws?.close();
  }

  private scheduleReconnect(): void {
    const min = this.opts.reconnectMinMs ?? 250;
    const max = this.opts.reconnectMaxMs ?? 8000;
    const delay = Math.min(max, min * 2 ** this.retries) * (0.5 + Math.random() / 2);
    this.retries++;
    this.stats.reconnects++;
    this.retryTimer = setTimeout(() => this.open(), delay);
  }

  private startPing(): void {
    this.stopPing();
    this.lastPong = Date.now();
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastPong > 20_000) return void this.ws?.close(); // dead link: reconnect
      this.send({ type: "ping", t: Date.now() });
    }, 5000);
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private send(msg: ClientMessage): void {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  // ---- incoming ------------------------------------------------------------------------------

  private onMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case "welcome":
        return this.onWelcome(msg);
      case "ops": {
        const chaos = this.opts.chaos;
        const deliver = () => this.applyRemote(msg.ops);
        if (!chaos) return deliver();
        const copies = Math.random() < chaos.duplicateRate ? 2 : 1;
        for (let i = 0; i < copies; i++) setTimeout(deliver, Math.random() * chaos.maxDelayMs);
        return;
      }
      case "ack":
        this.inflight = this.inflight.filter((op) => op.q > msg.q);
        return;
      case "presence":
        this.peers.set(msg.id, { id: msg.id, name: msg.name, color: msg.color, sel: msg.sel, seen: Date.now() });
        return this.emit("peers", this.peers);
      case "peer_left":
        this.peers.delete(msg.id);
        return this.emit("peers", this.peers);
      case "pong":
        this.lastPong = Date.now();
        this.rtt = Date.now() - msg.t;
        return this.emit("rtt", this.rtt);
      case "error":
        this.emit("error", { code: msg.code, message: msg.message, fatal: msg.fatal });
        if (msg.fatal && (msg.code === "unauthorized" || msg.code === "forbidden")) this.goOffline();
        return;
    }
  }

  private applyRemote(ops: Op[]): void {
    this.stats.opsReceived += ops.length;
    const change = this.doc.applyRemote(ops);
    if (change.applied.length < ops.length) this.stats.duplicates += ops.length - change.applied.length;
    if (change.patches.length > 0 || change.keys.length > 0) this.emit("remote", change);
    if (this.peers.size > 0) this.emit("peers", this.peers);
  }

  private onWelcome(msg: Extract<ServerMessage, { type: "welcome" }>): void {
    this.role = msg.role;
    const oldText = this.doc.text;
    const ownUnsent = this.doc.takeUnsent();
    const mine = msg.serverVv[this.replica] ?? 0;
    this.inflight = this.inflight.filter((op) => op.q > mine);
    const change: Change = { patches: [], keys: [], applied: [] };

    if (msg.snapshot) {
      this.stats.snapshots++;
      this.doc.load(msg.snapshot);
      // Our own work the snapshot lacks is replayed on top (the Doc drops what the server already has).
      const own = [...this.inflight, ...ownUnsent].sort((a, b) => a.q - b.q);
      this.doc.applyRemote(own);
      const d = diff(oldText, this.doc.text);
      if (d) change.patches.push(d satisfies Patch);
      change.keys.push(...this.doc.keys());
    } else if (msg.ops) {
      const c = this.doc.applyRemote(msg.ops);
      change.patches.push(...c.patches);
      change.keys.push(...c.keys);
    }
    // Ops we made while disconnected are now part of the outbox.
    this.inflight.push(...ownUnsent.filter((op) => op.q > mine && !this.inflight.includes(op)));
    this.inflight.sort((a, b) => a.q - b.q);

    this.peers = new Map(msg.peers.map((p) => [p.id, { ...p, seen: Date.now() }]));
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.welcomed = true;
    this.retries = 0;
    this.setStatus("online");
    this.startPing();
    if (change.patches.length > 0 || change.keys.length > 0) this.emit("remote", change);
    this.emit("peers", this.peers);

    if (this.inflight.length > 0) this.sendOps(this.inflight);
    this.touch();
    if (this.selection) {
      this.presenceDirty = true;
      this.setSelection(this.doc.resolve(this.selection.anchor) ?? 0, this.doc.resolve(this.selection.head) ?? 0);
    }
  }

  // ---- outgoing ------------------------------------------------------------------------------

  private touch(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, this.opts.flushDelayMs ?? 4);
  }

  private flush(): void {
    if (!this.online || this.role !== "write") return; // stays in the doc's unsent list, merging as it grows
    const ops = this.doc.takeUnsent();
    if (ops.length === 0) return;
    this.inflight.push(...ops);
    this.sendOps(ops);
  }

  private sendOps(ops: Op[]): void {
    this.stats.opsSent += ops.length;
    // Large batches are split so no single frame is enormous.
    for (let i = 0; i < ops.length; i += 500) this.send({ type: "ops", ops: ops.slice(i, i + 500) });
  }
}

function randomId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return "r" + Array.from(bytes, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 12);
}
