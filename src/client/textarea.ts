/**
 * Binds a <textarea> to a SyncClient and draws other people's carets and selections over it.
 *
 * Invariant: textarea.value always equals client.doc.text. Local typing is turned into a minimal
 * edit by diffing; remote changes arrive as patches that are applied to the textarea while the
 * local selection is carried across them, so nobody's cursor jumps while someone else types.
 *
 * Remote carets are drawn on transparent mirror layers that use exactly the same font, padding and
 * wrapping as the textarea, so a caret lands on the same pixel it would inside the real field.
 */

import type { Patch } from "../core/types.ts";
import type { PeerState, SyncClient } from "./sync.ts";

export interface TextareaBinding {
  destroy(): void;
  /** Re-read the doc into the textarea (after a snapshot) and redraw carets. */
  refresh(): void;
  /** Make the field read-only (view-only links). */
  setReadOnly(readOnly: boolean): void;
}

/** Move an index across a patch the way a caret should move. */
export function transformIndex(pos: number, patch: Patch, preferAfter = false): number {
  if (pos < patch.index) return pos;
  if (pos === patch.index && !preferAfter && patch.del === 0) return pos;
  if (pos >= patch.index + patch.del) return pos - patch.del + patch.ins.length;
  return patch.index + patch.ins.length; // inside a deleted span: land after the replacement
}

export function bindTextarea(textarea: HTMLTextAreaElement, layers: HTMLElement, client: SyncClient): TextareaBinding {
  const peerLayers = new Map<string, HTMLElement>();
  let frame = 0;

  const fit = () => {
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
  };

  const sync = () => {
    if (textarea.value !== client.doc.text) textarea.value = client.doc.text;
    fit();
  };

  const onInput = () => {
    client.setText(textarea.value);
    fit();
    publishSelection();
    scheduleDraw();
  };

  const publishSelection = () => {
    if (document.activeElement !== textarea) return;
    const backward = textarea.selectionDirection === "backward";
    const [s, e] = [textarea.selectionStart, textarea.selectionEnd];
    client.setSelection(backward ? e : s, backward ? s : e);
  };

  const onRemote = (change: { patches: Patch[] }) => {
    if (change.patches.length === 0) return scheduleDraw();
    let start = textarea.selectionStart;
    let end = textarea.selectionEnd;
    const scrollTop = textarea.scrollTop;
    for (const p of change.patches) {
      start = transformIndex(start, p);
      end = transformIndex(end, p);
      textarea.setRangeText(p.ins, p.index, p.index + p.del, "preserve");
    }
    if (textarea.value !== client.doc.text) textarea.value = client.doc.text; // never drift
    textarea.setSelectionRange(Math.min(start, textarea.value.length), Math.min(end, textarea.value.length), textarea.selectionDirection);
    textarea.scrollTop = scrollTop;
    fit();
    scheduleDraw();
  };

  const scheduleDraw = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      draw();
    });
  };

  const draw = () => {
    const text = textarea.value;
    const seen = new Set<string>();
    for (const peer of client.peers.values()) {
      const at = client.resolve(peer);
      if (!at) continue;
      seen.add(peer.id);
      let layer = peerLayers.get(peer.id);
      if (!layer) {
        layer = document.createElement("div");
        layer.className = "layer mirror";
        layer.setAttribute("aria-hidden", "true");
        layers.appendChild(layer);
        peerLayers.set(peer.id, layer);
      }
      paint(layer, text, at.anchor, at.head, peer);
    }
    for (const [id, layer] of peerLayers) {
      if (!seen.has(id)) {
        layer.remove();
        peerLayers.delete(id);
      }
    }
  };

  const onSelect = () => publishSelection();
  textarea.addEventListener("input", onInput);
  textarea.addEventListener("keyup", onSelect);
  textarea.addEventListener("mouseup", onSelect);
  textarea.addEventListener("focus", onSelect);
  document.addEventListener("selectionchange", onSelect);
  const offRemote = client.on("remote", onRemote);
  const offPeers = client.on("peers", scheduleDraw);
  const resize = new ResizeObserver(() => {
    fit();
    scheduleDraw();
  });
  resize.observe(textarea);
  sync();

  return {
    destroy() {
      textarea.removeEventListener("input", onInput);
      textarea.removeEventListener("keyup", onSelect);
      textarea.removeEventListener("mouseup", onSelect);
      textarea.removeEventListener("focus", onSelect);
      document.removeEventListener("selectionchange", onSelect);
      offRemote();
      offPeers();
      resize.disconnect();
      cancelAnimationFrame(frame);
    },
    refresh() {
      sync();
      scheduleDraw();
    },
    setReadOnly(readOnly) {
      textarea.readOnly = readOnly;
    },
  };
}

/** Draw one peer's caret or selection on a mirror layer. Text is invisible; only marks show. */
function paint(layer: HTMLElement, text: string, anchor: number, head: number, peer: PeerState): void {
  const a = Math.min(anchor, head, text.length);
  const b = Math.min(Math.max(anchor, head), text.length);
  layer.style.setProperty("--c", peer.color);
  layer.replaceChildren();

  const caret = document.createElement("span");
  caret.className = "caret";
  const flag = document.createElement("i");
  flag.textContent = peer.name; // textContent: names come from other users
  caret.append(document.createElement("b"), flag);

  layer.append(text.slice(0, a));
  if (b > a) {
    const mark = document.createElement("mark");
    mark.textContent = text.slice(a, b);
    const caretAtStart = head < anchor; // a backwards selection carries its caret at the left edge
    if (caretAtStart) layer.append(caret, mark);
    else layer.append(mark, caret);
  } else {
    layer.append(caret);
  }
  layer.append(text.slice(b) + "\u200b");
}
