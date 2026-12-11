/** Wire and storage types shared by the server, the browser client and the tests. */

export type ReplicaId = string;
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The identity of one character: the replica that typed it and a Lamport counter. */
export type Id = readonly [replica: ReplicaId, counter: number];

/** `[replica, firstCounter, count]`: a run of consecutively numbered characters. */
export type Range = readonly [replica: ReplicaId, counter: number, count: number];

interface OpBase {
  /** Originating replica. */
  r: ReplicaId;
  /** Per-replica sequence number: 1, 2, 3... with no gaps. Drives dedupe, acks and resume. */
  q: number;
  /** Lamport counter of the first id this op consumes. */
  c: number;
}

/** Insert `s` after the character `a` (null = document start). Code point i gets id (r, c + i). */
export interface InsertOp extends OpBase {
  t: "i";
  a: Id | null;
  s: string;
}

/** Tombstone every character in the given id ranges. */
export interface DeleteOp extends OpBase {
  t: "d";
  x: Range[];
}

/** Last-writer-wins register write, used for document metadata such as the title. */
export interface SetOp extends OpBase {
  t: "s";
  k: string;
  v: Json;
}

export type Op = InsertOp | DeleteOp | SetOp;

/** A text change in UTF-16 coordinates, applicable in order to a plain string. */
export interface Patch {
  index: number;
  del: number;
  ins: string;
}

export interface Change {
  /** Text edits caused by the applied ops, in order. */
  patches: Patch[];
  /** Metadata keys that changed. */
  keys: string[];
  /** The ops that were actually applied, in application order (buffered ops drain here too). */
  applied: Op[];
}

/** Run-length encoded document state. Tombstones keep only their length. */
export type Run = [replica: ReplicaId, counter: number, content: string | number, deleted?: 1];

export interface Snapshot {
  v: 1;
  vv: Record<ReplicaId, number>;
  clock: number;
  runs: Run[];
  map: Record<string, [counter: number, replica: ReplicaId, value: Json]>;
}

/** A caret that survives concurrent edits: "just after this character". */
export type Anchor = Id | null;

export interface Selection {
  anchor: Anchor;
  head: Anchor;
}

export function opExtent(op: Op): number {
  return op.t === "i" ? countCodePoints(op.s) : 1;
}

export function countCodePoints(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}
