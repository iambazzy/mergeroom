import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Doc } from "../src/core/doc.ts";
import { diff } from "../src/core/diff.ts";
import { ALPHABET, rng } from "./helpers.ts";

describe("text model equivalence", () => {
  it("matches a plain string across 20k random edits (crossing many chunk boundaries)", () => {
    const R = rng(42);
    const doc = new Doc("a");
    let model = "";
    for (let i = 0; i < 20_000; i++) {
      if (model.length > 0 && R.chance(0.3)) {
        // Work in code points so the model never cuts an emoji in half.
        const cps = [...model];
        const at = R.int(cps.length);
        const n = 1 + R.int(Math.min(40, cps.length - at));
        const before = cps.slice(0, at).join("").length;
        const removed = cps.slice(at, at + n).join("").length;
        doc.delete(before, removed);
        model = cps.slice(0, at).join("") + cps.slice(at + n).join("");
      } else {
        const cps = [...model];
        const at = R.int(cps.length + 1);
        let text = "";
        for (let k = 1 + R.int(R.chance(0.05) ? 200 : 4); k > 0; k--) text += R.pick(ALPHABET);
        doc.insert(cps.slice(0, at).join("").length, text);
        model = cps.slice(0, at).join("") + text + cps.slice(at).join("");
      }
      if (i % 2500 === 0) assert.equal(doc.text, model, `step ${i}`);
    }
    assert.equal(doc.text, model);
    assert.equal(doc.length, model.length);
  });

  it("keeps surrogate pairs whole", () => {
    const doc = new Doc("a");
    doc.insert(0, "a😀b");
    assert.equal(doc.length, 4);
    doc.delete(1, 2);
    assert.equal(doc.text, "ab");
    doc.insert(1, "🎉");
    assert.equal(doc.text, "a🎉b");
  });

  it("rejects out-of-range edits", () => {
    const doc = new Doc("a");
    doc.insert(0, "abc");
    assert.throws(() => doc.insert(4, "x"));
    assert.throws(() => doc.delete(2, 5));
  });

  it("folds consecutive typing into a single op", () => {
    const doc = new Doc("a");
    for (const [i, ch] of [..."hello world"].entries()) doc.insert(i, ch);
    const ops = doc.takeUnsent();
    assert.equal(ops.length, 1);
    assert.equal(ops[0]!.t === "i" && ops[0]!.s, "hello world");
  });

  it("does not fold typing across a remote edit or a send", () => {
    const a = new Doc("a");
    const b = new Doc("b");
    a.insert(0, "x");
    a.takeUnsent();
    a.insert(1, "y");
    assert.equal(a.takeUnsent().length, 1);
    b.insert(0, "r");
    a.applyRemote(b.takeUnsent());
    a.insert(a.length, "z");
    a.insert(a.length, "w");
    assert.equal(a.takeUnsent().length, 1);
  });
});

describe("remote patch application", () => {
  it("applying patches in order to the previous text yields the new text", () => {
    const R = rng(5);
    for (let trial = 0; trial < 200; trial++) {
      const a = new Doc("a");
      const b = new Doc("b");
      a.insert(0, "seed text");
      b.applyRemote(a.takeUnsent());
      for (let i = 0; i < 20; i++) {
        const w = R.chance(0.5) ? a : b;
        if (w.length > 2 && R.chance(0.4)) w.delete(R.int(w.length - 1), 1 + R.int(2));
        else w.insert(R.int(w.length + 1), R.pick(ALPHABET));
        // Both edit concurrently before syncing.
      }
      const before = b.text;
      const oa = a.takeUnsent();
      const ob = b.takeUnsent();
      const change = b.applyRemote(oa);
      let text = before;
      // b's own unsent edits are already in `before`, so patches apply on top of `before`.
      for (const p of change.patches) text = text.slice(0, p.index) + p.ins + text.slice(p.index + p.del);
      assert.equal(text, b.text, `trial ${trial}`);
      a.applyRemote(ob);
      assert.equal(a.text, b.text);
    }
  });
});

describe("diff", () => {
  it("finds the smallest splice", () => {
    assert.deepEqual(diff("hello world", "hello brave world"), { index: 6, del: 0, ins: "brave " });
    assert.deepEqual(diff("abcdef", "abef"), { index: 2, del: 2, ins: "" });
    assert.equal(diff("same", "same"), null);
  });
  it("never splits a surrogate pair", () => {
    const d = diff("a😀b", "a😁b")!;
    const out = "a😀b".slice(0, d.index) + d.ins + "a😀b".slice(d.index + d.del);
    assert.equal(out, "a😁b");
    assert.ok(d.del % 2 === 0);
  });
  it("round-trips random edits", () => {
    const R = rng(3);
    for (let i = 0; i < 500; i++) {
      const a = Array.from({ length: R.int(30) }, () => R.pick(ALPHABET)).join("");
      const b = Array.from({ length: R.int(30) }, () => R.pick(ALPHABET)).join("");
      const d = diff(a, b);
      const out = d ? a.slice(0, d.index) + d.ins + a.slice(d.index + d.del) : a;
      assert.equal(out, b);
    }
  });
});
