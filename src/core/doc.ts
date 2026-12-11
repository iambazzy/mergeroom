/**
 * One replica of a collaborative document.
 *
 * A Doc holds the text (an RGA, see sequence.ts), a few last-writer-wins fields, and the
 * bookkeeping that makes delivery safe over an unreliable network:
 *
 *  - every op carries a per-replica sequence number, so duplicates are dropped and a gap parks the
 *    op until its predecessors arrive;
 *  - an op whose anchor character has not arrived yet also waits;
 *  - `vv` (version vector) says exactly what this replica has, so a reconnecting client can ask for
 *    precisely what it is missing.
 *
 * Together this gives causal delivery without any central ordering: ops may be reordered,
 * duplicated or delayed arbitrarily and every replica still converges to the same text.
 */

import { diff } from "./diff.ts";
import { Sequence } from "./sequence.ts";
import type { Item } from "./sequence.ts";
import { countCodePoints, opExtent } from "./types.ts";
import type {
  Anchor,
  Change,
  DeleteOp,
  Id,
  InsertOp,
  Json,
  Op,
  Patch,
  Range,
  ReplicaId,
  SetOp,
  Snapshot,
} from "./types.ts";

export class DocError extends Error {}

interface Register {
  c: number;
  r: ReplicaId;
  v: Json;
}

export interface DocOptions {
  /** Compute text patches while applying remote ops. The server does not need them. */
  patches?: boolean;
  /** Most ops that may wait for missing predecessors before the peer is considered broken. */
  maxPending?: number;
}

export class Doc {
  readonly replica: ReplicaId;
  /** Last sequence number this replica issued. */
  seq = 0;
  /** Highest Lamport counter seen so far. */
  clock = 0;
  /** replica -> highest contiguous sequence number applied. */
  readonly vv = new Map<ReplicaId, number>();

  private names: string[] = [];
  private index = new Map<string, number>();
  private seqn: Sequence;
  private registers = new Map<string, Register>();
  private pending = new Map<ReplicaId, Op[]>();
  private pendingCount = 0;
  private unsent: Op[] = [];
  private mergeable: InsertOp | null = null;
  /** Code points in the mergeable run, so extending it is O(1) rather than a rescan. */
  private mergeableLen = 0;
  private readonly wantPatches: boolean;
  private readonly maxPending: number;

  constructor(replica: ReplicaId, opts: DocOptions = {}) {
    this.replica = replica;
    this.wantPatches = opts.patches ?? true;
    this.maxPending = opts.maxPending ?? 10_000;
    this.rid(replica);
    this.seqn = new Sequence(this.names);
  }

  // ---- reading -------------------------------------------------------------------------------

  get text(): string {
    return this.seqn.text();
  }

  /** Length in UTF-16 code units. */
  get length(): number {
    return this.seqn.length;
  }

  /** Characters stored including tombstones: the memory cost of history. */
  get itemCount(): number {
    return this.seqn.total;
  }

  get pendingOps(): number {
    return this.pendingCount;
  }

  get(key: string): Json | undefined {
    return this.registers.get(key)?.v;
  }

  keys(): string[] {
    return [...this.registers.keys()];
  }

  versionVector(): Record<ReplicaId, number> {
    return Object.fromEntries(this.vv);
  }

  // ---- local edits ---------------------------------------------------------------------------

  /** Insert text at a UTF-16 index. Consecutive typing is folded into one op until it is sent. */
  insert(index: number, text: string): void {
    if (text === "") return;
    if (index < 0 || index > this.length) throw new DocError(`insert index ${index} out of range`);
    const after = this.seqn.itemBefore(index);
    const n = countCodePoints(text);
    const prior = this.mergeable;
    const continues =
      prior !== null &&
      after !== null &&
      after.r === this.rid(this.replica) &&
      after.c === prior.c + this.mergeableLen - 1 &&
      this.clock === after.c;
    const r = this.rid(this.replica);
    const c = this.clock + 1;
    this.clock += n;
    let i = 0;
    let prev = after;
    for (const ch of text) prev = this.seqn.integrate(prev, c + i++, r, ch);
    if (continues && prior) {
      prior.s += text;
      this.mergeableLen += n;
      return;
    }
    const op: InsertOp = {
      t: "i",
      r: this.replica,
      q: ++this.seq,
      c,
      a: after ? this.idOf(after) : null,
      s: text,
    };
    this.vv.set(this.replica, this.seq);
    this.unsent.push(op);
    this.mergeable = op;
    this.mergeableLen = n;
  }

  /** Delete `len` UTF-16 units starting at `index`. */
  delete(index: number, len: number): void {
    if (len <= 0) return;
    if (index < 0 || index + len > this.length) throw new DocError(`delete [${index}, ${index + len}) out of range`);
    const items = this.seqn.liveRange(index, len);
    if (items.length === 0) return;
    const x: Range[] = [];
    let run: { r: ReplicaId; c: number; n: number } | null = null;
    for (const it of items) {
      const name = this.names[it.r]!;
      if (run && run.r === name && run.c + run.n === it.c) run.n++;
      else {
        if (run) x.push([run.r, run.c, run.n]);
        run = { r: name, c: it.c, n: 1 };
      }
      this.seqn.remove(it);
    }
    if (run) x.push([run.r, run.c, run.n]);
    this.issue({ t: "d", r: this.replica, q: 0, c: 0, x });
  }

  /** Make the text equal to `next` with the smallest edit. Returns whether anything changed. */
  setText(next: string): boolean {
    const d = diff(this.text, next);
    if (!d) return false;
    this.delete(d.index, d.del);
    this.insert(d.index, d.ins);
    return true;
  }

  set(key: string, value: Json): void {
    const op: SetOp = { t: "s", r: this.replica, q: 0, c: 0, k: key, v: value };
    this.issue(op);
    this.applySet(op);
  }

  private issue(op: DeleteOp | SetOp): void {
    op.q = ++this.seq;
    op.c = this.clock + 1;
    this.clock += 1;
    this.vv.set(this.replica, op.q);
    this.unsent.push(op);
    this.mergeable = null;
  }

  /** Hand over locally made ops that have not been sent. After this they can no longer be merged. */
  takeUnsent(): Op[] {
    const out = this.unsent;
    this.unsent = [];
    this.mergeable = null;
    return out;
  }

  hasUnsent(): boolean {
    return this.unsent.length > 0;
  }

  // ---- remote ops ----------------------------------------------------------------------------

  /** Apply ops from anywhere, in any order, any number of times. */
  applyRemote(ops: readonly Op[]): Change {
    const change: Change = { patches: [], keys: [], applied: [] };
    for (const op of ops) {
      const have = this.vv.get(op.r) ?? 0;
      if (op.q <= have) continue;
      if (op.q === have + 1 && this.isReady(op)) {
        this.apply(op, change);
        if (this.pendingCount > 0) this.drain(change);
      } else {
        this.park(op);
      }
    }
    return change;
  }

  /** Whether every character this op refers to is already here (so it can be applied now). */
  isReady(op: Op): boolean {
    if (op.t === "i") return op.a === null || this.lookup(op.a) !== undefined;
    if (op.t === "d") return op.x.every(([r, c, n]) => this.has(r, c, n));
    return true;
  }

  private has(replica: ReplicaId, c: number, n: number): boolean {
    const r = this.index.get(replica);
    if (r === undefined) return false;
    for (let k = 0; k < n; k++) if (!this.seqn.find(r, c + k)) return false;
    return true;
  }

  private park(op: Op): void {
    let list = this.pending.get(op.r);
    if (!list) this.pending.set(op.r, (list = []));
    let at = list.length;
    while (at > 0 && list[at - 1]!.q > op.q) at--;
    if (at > 0 && list[at - 1]!.q === op.q) return;
    list.splice(at, 0, op);
    if (++this.pendingCount > this.maxPending) throw new DocError("too many ops waiting for missing history");
  }

  private drain(change: Change): void {
    for (let progress = true; progress; ) {
      progress = false;
      for (const [replica, list] of this.pending) {
        const have = this.vv.get(replica) ?? 0;
        while (list.length > 0 && list[0]!.q <= have) {
          list.shift();
          this.pendingCount--;
        }
        const head = list[0];
        if (head && head.q === (this.vv.get(replica) ?? 0) + 1 && this.isReady(head)) {
          list.shift();
          this.pendingCount--;
          this.apply(head, change);
          progress = true;
        }
        if (list.length === 0) this.pending.delete(replica);
      }
    }
  }

  private apply(op: Op, change: Change): void {
    const r = this.rid(op.r);
    if (op.t === "i") {
      const after = op.a ? this.lookup(op.a)! : null;
      let prev = after;
      let first: Item | null = null;
      let i = 0;
      for (const ch of op.s) {
        prev = this.seqn.integrate(prev, op.c + i++, r, ch);
        first ??= prev;
      }
      if (this.wantPatches && first) change.patches.push({ index: this.seqn.indexOf(first), del: 0, ins: op.s });
    } else if (op.t === "d") {
      for (const [name, c, n] of op.x) {
        const rr = this.index.get(name)!;
        for (let k = 0; k < n; k++) {
          const item = this.seqn.find(rr, c + k)!;
          if (item.del) continue;
          const at = this.wantPatches ? this.seqn.indexOf(item) : 0;
          const width = item.u;
          this.seqn.remove(item);
          if (this.wantPatches) pushDelete(change.patches, at, width);
        }
      }
    } else if (this.applySet(op)) {
      change.keys.push(op.k);
    }
    this.vv.set(op.r, op.q);
    this.clock = Math.max(this.clock, op.c + opExtent(op) - 1);
    change.applied.push(op);
  }

  private applySet(op: SetOp): boolean {
    const cur = this.registers.get(op.k);
    if (cur && (cur.c > op.c || (cur.c === op.c && cur.r >= op.r))) return false;
    this.registers.set(op.k, { c: op.c, r: op.r, v: op.v });
    return true;
  }

  // ---- carets that survive concurrent edits --------------------------------------------------

  anchorAt(index: number): Anchor {
    const item = this.seqn.itemBefore(Math.max(0, Math.min(index, this.length)));
    return item ? this.idOf(item) : null;
  }

  /** Where an anchor points now, or undefined if the anchored character has not arrived yet. */
  resolve(anchor: Anchor): number | undefined {
    if (anchor === null) return 0;
    const item = this.lookup(anchor);
    if (!item) return undefined;
    return this.seqn.indexOf(item) + (item.del ? 0 : item.u);
  }

  // ---- snapshots -----------------------------------------------------------------------------

  snapshot(): Snapshot {
    return {
      v: 1,
      vv: this.versionVector(),
      clock: this.clock,
      runs: this.seqn.toRuns(),
      map: Object.fromEntries([...this.registers].map(([k, g]) => [k, [g.c, g.r, g.v]])),
    };
  }

  /**
   * Replace this replica's state with a snapshot. Own ops newer than the snapshot are not part of
   * it; the caller re-applies them afterwards with applyRemote (they are deduplicated by seq).
   */
  load(snap: Snapshot): void {
    if (snap.v !== 1) throw new DocError(`unsupported snapshot version ${String(snap.v)}`);
    this.names.length = 0;
    this.index.clear();
    this.rid(this.replica);
    this.seqn = Sequence.fromRuns(this.names, (n) => this.rid(n), snap.runs);
    this.registers = new Map(Object.entries(snap.map).map(([k, [c, r, v]]) => [k, { c, r, v }]));
    this.vv.clear();
    for (const [r, q] of Object.entries(snap.vv)) this.vv.set(r, q);
    this.clock = Math.max(this.clock, snap.clock);
    this.pending.clear();
    this.pendingCount = 0;
    this.mergeable = null;
  }

  static fromSnapshot(replica: ReplicaId, snap: Snapshot, opts: DocOptions = {}): Doc {
    const doc = new Doc(replica, opts);
    doc.load(snap);
    doc.seq = snap.vv[replica] ?? 0;
    return doc;
  }

  // ---- helpers -------------------------------------------------------------------------------

  private rid(name: string): number {
    let i = this.index.get(name);
    if (i === undefined) {
      i = this.names.length;
      this.names.push(name);
      this.index.set(name, i);
    }
    return i;
  }

  private idOf(item: Item): Id {
    return [this.names[item.r]!, item.c];
  }

  private lookup(id: Id): Item | undefined {
    const r = this.index.get(id[0]);
    return r === undefined ? undefined : this.seqn.find(r, id[1]);
  }
}

function pushDelete(patches: Patch[], index: number, width: number): void {
  const last = patches[patches.length - 1];
  if (last && last.ins === "" && last.index === index) last.del += width;
  else patches.push({ index, del: width, ins: "" });
}
