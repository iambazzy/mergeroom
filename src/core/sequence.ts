/**
 * The ordered character store behind the text CRDT (an RGA: replicated growable array).
 *
 * Every character is an item with a unique (counter, replica) id. A new item is placed right after
 * the item it was typed after, then moved right past any item with a greater id. That single rule
 * makes concurrent inserts at the same spot land in the same order on every replica.
 *
 * Items live in chunks of at most CHUNK_MAX. Chunks cache their visible UTF-16 length, so turning
 * an index into an item (and back) costs O(chunks + chunk size) instead of O(document).
 */

import type { Run } from "./types.ts";

const CHUNK_MAX = 256;
const CHUNK_FILL = 192;

export interface Item {
  c: number;
  r: number;
  /** The code point, or "" once deleted (tombstones keep their id and position only). */
  ch: string;
  /** UTF-16 length of `ch` while alive (1 or 2). */
  u: number;
  del: boolean;
  chunk: Chunk;
}

export interface Chunk {
  items: Item[];
  /** Sum of `u` over the live items in this chunk. */
  vis: number;
  idx: number;
}

export class Sequence {
  chunks: Chunk[] = [{ items: [], vis: 0, idx: 0 }];
  /** Per replica index: counter -> item. */
  private byId: Map<number, Item>[] = [];
  /** Live length in UTF-16 code units, the same unit a textarea or JS string uses. */
  length = 0;
  /** Items including tombstones. */
  total = 0;
  private cache: string | null = "";

  private readonly names: string[];

  constructor(names: string[]) {
    this.names = names;
  }

  find(r: number, c: number): Item | undefined {
    return this.byId[r]?.get(c);
  }

  private greater(c1: number, r1: number, c2: number, r2: number): boolean {
    return c1 > c2 || (c1 === c2 && this.names[r1]! > this.names[r2]!);
  }

  /** Place a new item after `after` (null = start), skipping items that outrank it. */
  integrate(after: Item | null, c: number, r: number, ch: string): Item {
    let ci = after ? after.chunk.idx : 0;
    let oi = after ? after.chunk.items.indexOf(after) + 1 : 0;
    for (;;) {
      const chunk = this.chunks[ci]!;
      if (oi >= chunk.items.length) {
        if (ci + 1 >= this.chunks.length) break;
        ci++;
        oi = 0;
        continue;
      }
      const next = chunk.items[oi]!;
      if (this.greater(next.c, next.r, c, r)) oi++;
      else break;
    }
    const chunk = this.chunks[ci]!;
    const u = ch.length;
    const item: Item = { c, r, ch, u, del: false, chunk };
    chunk.items.splice(oi, 0, item);
    chunk.vis += u;
    this.length += u;
    this.total++;
    this.cache = null;
    let ids = this.byId[r];
    if (!ids) ids = this.byId[r] = new Map();
    ids.set(c, item);
    if (chunk.items.length > CHUNK_MAX) this.split(chunk);
    return item;
  }

  private split(chunk: Chunk): void {
    const half = chunk.items.length >> 1;
    const moved = chunk.items.splice(half);
    const right: Chunk = { items: moved, vis: 0, idx: chunk.idx + 1 };
    for (const it of moved) {
      it.chunk = right;
      if (!it.del) right.vis += it.u;
    }
    chunk.vis -= right.vis;
    this.chunks.splice(chunk.idx + 1, 0, right);
    for (let i = right.idx + 1; i < this.chunks.length; i++) this.chunks[i]!.idx = i;
  }

  /** Tombstone an item. Returns false if it was already deleted. */
  remove(item: Item): boolean {
    if (item.del) return false;
    item.del = true;
    item.chunk.vis -= item.u;
    this.length -= item.u;
    item.ch = "";
    this.cache = null;
    return true;
  }

  /** UTF-16 offset of the start of `item` (for a tombstone: where it used to be). */
  indexOf(item: Item): number {
    let n = 0;
    for (let i = 0; i < item.chunk.idx; i++) n += this.chunks[i]!.vis;
    for (const it of item.chunk.items) {
      if (it === item) break;
      if (!it.del) n += it.u;
    }
    return n;
  }

  /** The live item whose end is at or before `index`, closest to it. Null at the start. */
  itemBefore(index: number): Item | null {
    if (index <= 0) return null;
    let acc = 0;
    let ci = 0;
    while (ci < this.chunks.length - 1 && acc + this.chunks[ci]!.vis < index) {
      acc += this.chunks[ci]!.vis;
      ci++;
    }
    let last: Item | null = null;
    for (; ci < this.chunks.length; ci++) {
      for (const it of this.chunks[ci]!.items) {
        if (it.del) continue;
        if (acc + it.u > index) return last;
        acc += it.u;
        last = it;
        if (acc === index) return last;
      }
    }
    return last;
  }

  /** Live items that start inside [index, index + len). */
  liveRange(index: number, len: number): Item[] {
    const out: Item[] = [];
    let acc = 0;
    let ci = 0;
    while (ci < this.chunks.length - 1 && acc + this.chunks[ci]!.vis <= index) {
      acc += this.chunks[ci]!.vis;
      ci++;
    }
    const end = index + len;
    for (; ci < this.chunks.length && acc < end; ci++) {
      for (const it of this.chunks[ci]!.items) {
        if (it.del) continue;
        if (acc >= end) break;
        if (acc >= index) out.push(it);
        acc += it.u;
      }
    }
    return out;
  }

  text(): string {
    if (this.cache === null) {
      const parts: string[] = [];
      for (const chunk of this.chunks) for (const it of chunk.items) if (!it.del) parts.push(it.ch);
      this.cache = parts.join("");
    }
    return this.cache;
  }

  *items(): IterableIterator<Item> {
    for (const chunk of this.chunks) yield* chunk.items;
  }

  /** Run-length encode: consecutive ids in the same state become one run. */
  toRuns(): Run[] {
    const runs: Run[] = [];
    let cur: { r: number; c: number; next: number; del: boolean; text: string; n: number } | null = null;
    const flush = () => {
      if (!cur) return;
      const name = this.names[cur.r]!;
      runs.push(cur.del ? [name, cur.c, cur.n, 1] : [name, cur.c, cur.text]);
      cur = null;
    };
    for (const it of this.items()) {
      if (cur && cur.r === it.r && cur.next === it.c && cur.del === it.del) {
        cur.next++;
        cur.n++;
        cur.text += it.ch;
      } else {
        flush();
        cur = { r: it.r, c: it.c, next: it.c + 1, del: it.del, text: it.ch, n: 1 };
      }
    }
    flush();
    return runs;
  }

  /** Rebuild from runs produced by toRuns(). `intern` maps a replica name to its index. */
  static fromRuns(names: string[], intern: (name: string) => number, runs: readonly Run[]): Sequence {
    const seq = new Sequence(names);
    seq.chunks = [];
    let chunk: Chunk = { items: [], vis: 0, idx: 0 };
    seq.chunks.push(chunk);
    const put = (r: number, c: number, ch: string, del: boolean) => {
      if (chunk.items.length >= CHUNK_FILL) {
        chunk = { items: [], vis: 0, idx: seq.chunks.length };
        seq.chunks.push(chunk);
      }
      const u = del ? 0 : ch.length;
      const item: Item = { c, r, ch: del ? "" : ch, u, del, chunk };
      chunk.items.push(item);
      if (!del) {
        chunk.vis += u;
        seq.length += u;
      }
      seq.total++;
      let ids = seq.byId[r];
      if (!ids) ids = seq.byId[r] = new Map();
      ids.set(c, item);
    };
    for (const [name, c0, content, deleted] of runs) {
      const r = intern(name);
      if (deleted) {
        // A tombstone's width is unknown, so it keeps u = 1 only for ordering; it never counts as live.
        for (let i = 0; i < (content as number); i++) put(r, c0 + i, "", true);
      } else {
        let i = 0;
        for (const ch of content as string) put(r, c0 + i++, ch, false);
      }
    }
    if (seq.chunks[0]!.items.length === 0 && seq.chunks.length === 1) seq.chunks[0]!.vis = 0;
    seq.cache = null;
    return seq;
  }
}
