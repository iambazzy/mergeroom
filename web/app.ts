/** Browser entry: a landing page at "/" and the collaborative editor at "/r/<room>". */

import { SyncClient } from "../src/client/sync.ts";
import type { Status } from "../src/client/sync.ts";
import { bindTextarea } from "../src/client/textarea.ts";
import { COLORS } from "../src/protocol.ts";

const ADJ = ["Amber", "Brisk", "Calm", "Dapper", "Eager", "Fuzzy", "Gentle", "Hazel", "Ivory", "Jolly", "Keen", "Lucky", "Mellow", "Nimble", "Plucky", "Quiet", "Rusty", "Sunny", "Swift", "Witty"];
const ANIMAL = ["Otter", "Heron", "Lynx", "Panda", "Falcon", "Gecko", "Badger", "Walrus", "Ibis", "Koala", "Marten", "Newt", "Osprey", "Quokka", "Raven", "Stoat", "Tapir", "Wren", "Yak", "Zebu"];

const LOGO = `<svg viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14" fill="#1c1917"/><path d="M14 44V22l9 12 9-12v22" fill="none" stroke="#f4efe6" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><rect x="40" y="18" width="5" height="28" rx="2.5" fill="#e4572e"/><rect x="49" y="26" width="5" height="20" rx="2.5" fill="#2563eb" opacity=".9"/></svg>`;

type Attrs = Record<string, string | boolean | ((e: Event) => void)>;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === "function") el.addEventListener(k.replace(/^on/, ""), v);
    else if (typeof v === "boolean") v && el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  el.append(...kids);
  return el;
}

function pick<T>(xs: T[]): T {
  return xs[Math.floor(Math.random() * xs.length)]!;
}

function newRoomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(3));
  return `${pick(ADJ).toLowerCase()}-${pick(ANIMAL).toLowerCase()}-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function identity(): { name: string; color: string } {
  const params = new URLSearchParams(location.search);
  try {
    const saved = sessionStorage.getItem("mergeroom:identity");
    if (saved && !params.get("name")) return JSON.parse(saved);
  } catch {
    /* storage unavailable: fall through to a fresh identity */
  }
  const id = { name: params.get("name") ?? `${pick(ADJ)} ${pick(ANIMAL)}`, color: pick(COLORS) };
  try {
    sessionStorage.setItem("mergeroom:identity", JSON.stringify(id));
  } catch {
    /* ignore */
  }
  return id;
}

// ------------------------------------------------------------------------------------ landing

function landing(root: HTMLElement): void {
  const input = h("input", { placeholder: "room name", "aria-label": "Room name", maxlength: "64" });
  const open = () => {
    const id = input.value.trim().replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 64);
    if (id) location.href = `/r/${id}`;
  };
  input.addEventListener("keydown", (e) => e.key === "Enter" && open());
  const logo = h("span", { class: "brand" });
  logo.innerHTML = LOGO;
  logo.append("mergeroom");
  root.append(
    h(
      "main",
      { class: "landing" },
      logo,
      h(
        "section",
        { class: "hero" },
        h("h1", {}, "Write together. ", h("em", {}, "Merge")  , " everything."),
        h("p", {}, "A realtime collaboration server you can run yourself. Open a document in two tabs and type: edits merge without conflicts, carets move live, and going offline loses nothing."),
        h(
          "div",
          { class: "cta" },
          h("a", { class: "btn", href: `/r/${newRoomId()}` }, "New document →"),
          h("div", { class: "join" }, input, h("button", { class: "btn ghost", onclick: open }, "Open")),
        ),
      ),
      h(
        "div",
        { class: "tip" },
        "Try it: open the same document in a second tab, switch one to ",
        h("b", {}, "Offline"),
        ", type in both, then switch it back on.",
      ),
      h(
        "div",
        { class: "grid" },
        card("Conflict-free", "A sequence CRDT merges concurrent edits the same way on every device, in any order."),
        card("Offline-first", "Edits apply instantly and wait in an outbox. Reconnect and they sync, exactly once."),
        card("Durable", "Every op is fsynced to a write-ahead log before it is acknowledged. Kill -9 loses nothing."),
        card("Time travel", "Scrub back through the full history of a document and restore any version."),
      ),
      h("p", { class: "foot" }, "Open source · MIT · no accounts, no tracking"),
    ),
  );
}

function card(title: string, body: string): HTMLElement {
  return h("div", { class: "card" }, h("h3", {}, title), h("p", {}, body));
}

// ------------------------------------------------------------------------------------- editor

async function editor(root: HTMLElement, room: string): Promise<void> {
  const params = new URLSearchParams(location.search);
  const token = params.get("t") ?? undefined;
  const me = identity();
  const auth = token ? { Authorization: `Bearer ${token}` } : undefined;
  const wsUrl = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/${room}`;
  const config = (await (await fetch("/api/config")).json().catch(() => ({ secure: false }))) as { secure: boolean };

  const client = new SyncClient({ url: wsUrl, name: me.name, color: me.color, ...(token ? { token } : {}) });
  (window as unknown as { mergeroom: SyncClient }).mergeroom = client; // handy for poking from the console

  // ---- layout
  const title = h("input", { class: "title", placeholder: "Untitled document", "aria-label": "Document title", maxlength: "120" });
  const status = h("span", { class: "pill", role: "status" }, h("i"), h("span", {}, "Connecting…"));
  const avatars = h("div", { class: "avatars", "aria-label": "People here" });
  const offlineBtn = h("button", { class: "tool coral", "aria-pressed": "false", title: "Disconnect this tab to see offline merging" }, "Go offline");
  const shareBtn = h("button", { class: "tool" }, config.secure ? "Share view-only link" : "Copy link");
  const historyBtn = h("button", { class: "tool", "aria-pressed": "false" }, "History");
  const inspectBtn = h("button", { class: "tool", "aria-pressed": "false" }, "Inspector");
  const brand = h("a", { class: "brand", href: "/", title: "mergeroom home" });
  brand.innerHTML = LOGO;
  brand.append("mergeroom");

  const textarea = h("textarea", { id: "doc", class: "mirror", spellcheck: "true", placeholder: "Start typing. Open this page in another tab to collaborate…", "aria-label": "Document" });
  const layers = h("div", { class: "layers" });
  const preview = h("div", { class: "preview mirror" });
  const banner = h("div", { class: "banner" }, "View only");
  const sheet = h("div", { class: "sheet" }, textarea, layers, preview);

  const inspector = h("aside", { class: "panel", "aria-label": "Inspector" });
  const rows: Record<string, HTMLElement> = {};
  const dl = h("dl");
  for (const k of ["replica", "role", "connection", "round trip", "characters", "stored items", "unsynced edits", "waiting on history", "ops sent", "ops received", "duplicates dropped", "snapshots", "reconnects"]) {
    rows[k] = h("dd", {}, "-");
    dl.append(h("dt", {}, k), rows[k]);
  }
  const chaos = h("input", { type: "checkbox", "aria-label": "Network chaos" });
  inspector.append(
    h("h4", {}, "Under the hood"),
    dl,
    h("label", { class: "switch" }, "Network chaos", chaos),
    h("p", { class: "hint" }, "Chaos delays, reorders and duplicates every incoming edit on this tab. The text still converges, because every op carries its own causal position."),
  );

  const slider = h("input", { type: "range", min: "0", max: "0", value: "0", "aria-label": "Version" });
  const meta = h("div", { class: "meta" });
  const restore = h("button", { class: "btn" }, "Restore this version");
  const closeHistory = h("button", { class: "btn ghost" }, "Back to live");
  const history = h("div", { class: "history" }, h("div", { class: "row" }, slider, restore, closeHistory), meta);

  root.append(
    h("header", { class: "bar" }, brand, title, avatars, status, h("div", { class: "tools" }, offlineBtn, shareBtn, historyBtn, inspectBtn)),
    h("main", { class: "stage" }, sheet, inspector),
    history,
  );

  const binding = bindTextarea(textarea, layers, client);

  // ---- title (a synced field)
  let titleTimer: ReturnType<typeof setTimeout> | undefined;
  title.addEventListener("input", () => {
    clearTimeout(titleTimer);
    titleTimer = setTimeout(() => client.setTitle(title.value), 250);
  });
  const showTitle = () => {
    const t = client.doc.get("title");
    if (typeof t === "string" && document.activeElement !== title) title.value = t;
    document.title = `${(typeof t === "string" && t) || "Untitled"} · mergeroom`;
  };
  client.on("remote", showTitle);

  // ---- status, people, role
  const renderStatus = () => {
    const waiting = client.unacked;
    const label: Record<Status, string> = { connecting: "Connecting…", online: waiting ? "Saving…" : "Live · saved", reconnecting: "Reconnecting…", offline: "Offline" };
    let text = label[client.status];
    if (client.status !== "online" && waiting > 0) text += ` · ${waiting} edit${waiting === 1 ? "" : "s"} waiting`;
    status.lastChild!.textContent = text;
    status.className = `pill${client.status === "online" ? (waiting ? " warn" : "") : client.status === "offline" ? " off" : " warn"}`;
    offlineBtn.setAttribute("aria-pressed", String(client.status === "offline"));
    offlineBtn.textContent = client.status === "offline" ? "Go online" : "Go offline";
  };
  const renderPeers = () => {
    avatars.replaceChildren();
    const all = [{ name: `${me.name} (you)`, color: me.color }, ...client.peers.values()];
    for (const p of all.slice(0, 7)) {
      const a = h("div", { class: "avatar", title: p.name });
      a.style.background = p.color;
      a.textContent = p.name.trim().slice(0, 1).toUpperCase();
      avatars.append(a);
    }
    if (all.length > 7) avatars.append(h("div", { class: "avatar", style: "background:#78716c" }, `+${all.length - 7}`));
  };
  const renderRole = () => {
    binding.setReadOnly(client.role === "read");
    banner.remove();
    if (client.role === "read") sheet.append(banner);
    offlineBtn.toggleAttribute("disabled", false);
  };
  client.on("status", () => {
    renderStatus();
    renderRole();
    showTitle();
    binding.refresh();
  });
  client.on("peers", renderPeers);
  client.on("error", (e) => {
    if (e.code === "unauthorized") toast("This link is missing, invalid or expired.");
    else if (e.fatal) toast(`Disconnected: ${e.message}`);
  });
  const inspect = () => {
    const d = client.doc;
    const set = (k: string, v: string | number) => (rows[k]!.textContent = String(v));
    set("replica", client.replica);
    set("role", client.role);
    set("connection", client.status);
    set("round trip", client.rtt ? `${client.rtt} ms` : "-");
    set("characters", d.length.toLocaleString());
    set("stored items", d.itemCount.toLocaleString());
    set("unsynced edits", client.unacked);
    set("waiting on history", d.pendingOps);
    set("ops sent", client.stats.opsSent);
    set("ops received", client.stats.opsReceived);
    set("duplicates dropped", client.stats.duplicates);
    set("snapshots", client.stats.snapshots);
    set("reconnects", client.stats.reconnects);
  };
  setInterval(() => {
    renderStatus();
    if (inspector.classList.contains("open")) inspect();
  }, 250);
  renderPeers();
  renderStatus();

  // ---- buttons
  offlineBtn.addEventListener("click", () => (client.status === "offline" ? client.goOnline() : client.goOffline()));
  inspectBtn.addEventListener("click", () => {
    const open = inspector.classList.toggle("open");
    inspectBtn.setAttribute("aria-pressed", String(open));
    inspect();
  });
  chaos.addEventListener("change", () => client.setChaos(chaos.checked ? { maxDelayMs: 900, duplicateRate: 0.3 } : null));
  shareBtn.addEventListener("click", async () => {
    const url = new URL(location.href);
    url.search = "";
    if (config.secure) {
      const res = await fetch(`/api/rooms/${room}/share`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ role: "read", ttl: "7d" }) });
      if (!res.ok) return toast("Only editors can create share links.");
      url.searchParams.set("t", ((await res.json()) as { token: string }).token);
    }
    await navigator.clipboard?.writeText(url.toString()).catch(() => undefined);
    toast(config.secure ? "View-only link copied (valid 7 days)" : "Link copied");
  });

  // ---- history / time travel
  let previewText: string | null = null;
  let previewTitle: string | null = null;
  let fetchTimer: ReturnType<typeof setTimeout> | undefined;
  const api = (path: string) => fetch(`/api/rooms/${room}/${path}`, { headers: auth });
  const stopPreview = () => {
    previewText = null;
    sheet.classList.remove("previewing");
    history.classList.remove("open");
    historyBtn.setAttribute("aria-pressed", "false");
  };
  const loadVersion = async () => {
    const res = await api(`history?at=${slider.value}`);
    if (!res.ok) return;
    const v = (await res.json()) as { n: number; ops: number; ts: number; text: string; title: string | null };
    previewText = v.text;
    previewTitle = v.title;
    preview.textContent = v.text + "​";
    sheet.classList.add("previewing");
    meta.textContent = `op ${v.n} of ${v.ops}${v.ts ? ` · ${new Date(v.ts).toLocaleString()}` : " · the empty document"}`;
  };
  historyBtn.addEventListener("click", async () => {
    if (history.classList.contains("open")) return stopPreview();
    const res = await api("timeline");
    if (!res.ok) return toast("History is not available for this link.");
    const { ops } = (await res.json()) as { ops: number };
    slider.max = String(ops);
    slider.value = String(ops);
    history.classList.add("open");
    historyBtn.setAttribute("aria-pressed", "true");
    restore.toggleAttribute("disabled", client.role === "read");
    await loadVersion();
  });
  slider.addEventListener("input", () => {
    clearTimeout(fetchTimer);
    fetchTimer = setTimeout(loadVersion, 60);
  });
  closeHistory.addEventListener("click", stopPreview);
  restore.addEventListener("click", () => {
    if (previewText === null) return;
    client.setText(previewText);
    if (previewTitle !== null) client.setTitle(previewTitle);
    binding.refresh();
    stopPreview();
    toast("Version restored. It is a new edit, so nothing is lost.");
  });
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(msg: string): void {
  document.querySelector(".toast")?.remove();
  const el = h("div", { class: "toast", role: "status" }, msg);
  document.body.append(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 3200);
}

// -------------------------------------------------------------------------------------- start

const root = document.getElementById("app")!;
const match = /^\/r\/([A-Za-z0-9_-]{1,64})\/?$/.exec(location.pathname);
if (match) void editor(root, match[1]!);
else landing(root);
