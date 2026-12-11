<p align="center">
  <img src="docs/assets/banner.png" alt="mergeroom: a real-time collaborative editing server built on a CRDT" width="100%">
</p>

<h1 align="center">mergeroom</h1>

<p align="center">
  <b>A self-hosted real-time collaboration server.</b><br>
  Google Docs-style multiplayer editing on a CRDT: concurrent edits always merge, offline edits sync when you're back,
  and a <code>kill -9</code> never loses an acknowledged keystroke.
</p>

<p align="center">
  <a href="https://github.com/iambazzy/mergeroom/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/iambazzy/mergeroom/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node 22+" src="https://img.shields.io/badge/node-22%2B-e4572e?labelColor=1c1917">
  <img alt="TypeScript, no build step" src="https://img.shields.io/badge/typescript-no%20build%20step-e4572e?labelColor=1c1917">
  <img alt="One runtime dependency" src="https://img.shields.io/badge/runtime%20deps-1%20(ws)-e4572e?labelColor=1c1917">
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-e4572e?labelColor=1c1917"></a>
</p>

mergeroom is the backend of a collaborative editor, written from scratch: a **sequence CRDT** (RGA) for conflict-free
text merging, a **WebSocket sync server** with a **crash-safe write-ahead log**, **live cursors and presence**,
**offline-first editing**, and **time-travel version history**, plus a small web app to try it in two browser tabs.
If you're looking for a minimal, readable alternative to Yjs or Automerge plus a server, or want to see how
real-time collaborative editing works end to end, this is it.

## Try it in 30 seconds

```bash
git clone https://github.com/iambazzy/mergeroom.git
cd mergeroom
npm install
npm start            # http://127.0.0.1:8787
```

Open the page, click **New document**, then open the same URL in a second tab (or send it to a friend).

1. Type in both tabs at once: nothing is lost, both carets are visible.
2. Click **Go offline** in one tab and keep typing in both. Click **Go online**: both edits merge.
3. Click **History**, drag the slider back through the document's life, and **Restore** any version.
4. Click **Inspector**, turn on **Network chaos** and watch the text still converge while ops arrive late, out of order and twice.

Needs Node 22.18 or newer. TypeScript runs directly (type stripping), so there is no compile step.

<table>
<tr>
<td width="50%"><img src="docs/assets/shot-merged.png" alt="Two offline edits merged into one document with a live remote caret"><br><sub><b>Two offline edits, merged.</b> Ada and Lin each added a line while disconnected; neither was lost. Lin's caret is live.</sub></td>
<td width="50%"><img src="docs/assets/shot-history.png" alt="History slider scrubbing back to an earlier version of the document"><br><sub><b>Time travel.</b> Replay the log up to any operation and restore it as a new edit.</sub></td>
</tr>
</table>

## What it does

| | |
|---|---|
| **Conflict-free merging** | Any number of people edit the same text at once. Every replica converges to the same result regardless of the order ops arrive in, including duplicates and long delays. |
| **Offline-first** | Edits apply locally at once and queue in an outbox. On reconnect they are sent exactly once and merged. The server resumes from a version vector, or sends a snapshot when a client is far behind. |
| **Durable** | An op is appended to a checksummed write-ahead log and `fsync`ed (group-committed) **before** it is acknowledged or broadcast. Recovery replays from the newest keyframe and truncates a torn tail. |
| **Live presence** | Carets and selections are anchored to characters, not offsets, so they stay in the right place while other people type. |
| **Time travel** | Every operation is kept, so any past version can be reconstructed, previewed and restored (as a new edit; history is never rewritten). |
| **Access control** | Optional HMAC-signed room tokens with `read` and `write` roles. Read-only links can't edit, and the server enforces it. |
| **Safe by default** | Strict validation of every incoming op, rate limiting, document size limits, backpressure that drops slow consumers, path-traversal-proof static serving. |
| **Observable** | Prometheus metrics at `/metrics`, a health check at `/healthz`, and an in-app inspector. |

## How it works

```mermaid
flowchart LR
  subgraph Browser A
    TA[textarea] -->|diff| DA[Doc: RGA CRDT]
  end
  subgraph Browser B
    TB[textarea] -->|diff| DB[Doc: RGA CRDT]
  end
  DA <-->|"ops · acks · presence"| WS((WebSocket))
  DB <-->|"ops · acks · presence"| WS
  WS --> R[Room: server replica]
  R -->|"1. append"| WAL[(wal.ndjson<br/>crc32 per record)]
  R -.->|"every N ops"| KF[(keyframes<br/>run-length snapshots)]
  WAL -->|"2. fsync"| R
  R -->|"3. broadcast + ack"| WS
```

**The CRDT.** Text is a sequence of characters, each with a globally unique id `(replica, counter)` and the id of the
character it was typed after. Concurrent inserts at the same spot are ordered by a deterministic rule (higher Lamport
counter first, replica id as the tie-break), so all replicas build the same sequence. Deletes mark characters as
tombstones. Consecutive typing coalesces into one run-length operation, and snapshots store runs, so a long paragraph
costs a few bytes of metadata, not one object per character. See [`src/core/sequence.ts`](src/core/sequence.ts).

**Delivery.** Each replica numbers its ops `1, 2, 3…`. A receiver applies an op only when it has the previous one *and* the
character it refers to; otherwise it parks the op until the gap is filled. That one rule gives duplicate suppression, safe
resend after reconnect, and tolerance for reordering. See [`src/core/doc.ts`](src/core/doc.ts).

**The server.** A room is just another replica plus a log. Order of operations on the hot path is *apply → append →
fsync → broadcast and ack*, so nobody ever sees an edit that could vanish in a crash. Appends are group-committed: while one
`fsync` is in flight, new records queue and share the next one. See [`src/server/room.ts`](src/server/room.ts) and
[`src/server/store.ts`](src/server/store.ts).

**Recovery.** A keyframe is a snapshot taken every N ops. On start, the room loads the newest keyframe and replays the log from
its offset. A record with a bad checksum at the tail (a torn write) is truncated; one in the middle is reported as corruption.

## Guarantees and honest limits

What the test suite proves (see below):

- **Convergence:** replicas that have seen the same set of ops have the same text, in any delivery order, with duplicates.
- **Intent preservation:** concurrent inserts are never interleaved character by character within a typed run.
- **Durability:** with the default `strict` mode, an op that was acknowledged survives `kill -9` and power-loss-style truncation of the log tail.

What it does **not** do (yet):

- **Plain text only.** No rich text, no formatting marks. The editor is a `<textarea>`.
- **No garbage collection of tombstones.** History is the feature (time travel), but a document that is edited heavily forever only grows. Snapshots compress deleted runs to a length.
- **No collaborative undo.** Use History to restore.
- **A reload starts a new replica,** so edits made offline and then lost to a closed tab are not recovered. Persisting the outbox in IndexedDB is the obvious next step.
- **One server process.** Rooms are not sharded or replicated across machines. A room lives on one node.
- **IME composition** (e.g. CJK input) is applied via the browser's `input` events and works in practice, but it is not covered by the tests.

## Tested like infrastructure

```bash
npm test      # 70+ tests, ~15 s
```

| Suite | What it checks |
|---|---|
| `convergence` | Randomised multi-replica fuzzing (750+ seeds): arbitrary ops, arbitrary delivery order, duplicates and drops all converge. Deliberately breaking the ordering rule makes these tests fail. |
| `sequence` | The chunked sequence against a naive model over 20,000 random ops; surrogate pairs and emoji. |
| `store` | Restore from log, keyframe replay, torn tail, corrupted checksum, group-commit batching, time travel at random points. |
| `server` | Real WebSocket clients: late joiner, resume without snapshot, far-behind snapshot resync, server restart, network chaos, 6 clients with random edits and disconnects. |
| `security` | Garbage frames, 11 classes of invalid op, id reuse, rate limits, size limits, tokens, read-only roles, path traversal. |
| `crash` | Spawns the real server as a child process, types into it, `SIGKILL`s it six times mid-stream, and checks the survivors match the server. |
| `e2e` | Real Chromium: two tabs converge, carets and avatars, offline merge, history and restore. |

## Performance

Measured with `npm run bench` on a 2-core 2.1 GHz cloud VM (Node 22). Server, clients and the load generator share those two cores, so server numbers are conservative.

| Measurement | Result |
|---|---|
| Local typing (append) | ~375,000 chars/s |
| Local random inserts and deletes | ~300,000 ops/s |
| Remote apply (random edits) | ~1,000,000 ops/s |
| Memory | ~270 bytes of heap per character in a randomly edited document |
| Load a 100k-character snapshot | ~70 ms |
| Keystroke to remote screen, 20 clients, `fsync` on | **p50 3 ms · p99 6 ms** |
| 32 writers, strict durability | ~3,100 ops/s, **27 `fsync`s for 16,000 ops** (group commit) |
| Cold start, replay a 100,000-op log | ~120 ms |

The full output is in [`docs/bench-output.txt`](docs/bench-output.txt). Your numbers will differ; the group-commit ratio is the interesting one.

## Run it for real

```bash
node src/server/main.ts --port 8787 --host 0.0.0.0 --data ./data
```

| Option | Meaning |
|---|---|
| `--secret <s>` or `$MERGEROOM_SECRET` | Require signed room tokens. Without it, anyone with a room name can edit. |
| `--durability strict\|relaxed` | `strict` acks after `fsync` (default). `relaxed` acks immediately and flushes in the background. |
| `--no-fsync` | Skip `fsync` (benchmarks, tests). Not crash-safe. |
| `--keyframe-every <n>` | Ops between snapshots (default 2000). |
| `--idle <seconds>` | Unload empty rooms after this long (default 30). |

```bash
# Mint a view-only token for a room, valid for 7 days
node src/server/main.ts token --room launch-notes --role read --ttl 7d --secret "$MERGEROOM_SECRET"
# Open  http://host:8787/r/launch-notes?t=<token>
```

**Docker:**

```bash
docker build -t mergeroom .
docker run -p 8787:8787 -v mergeroom-data:/data -e MERGEROOM_SECRET=change-me mergeroom
```

**HTTP API**

| Endpoint | |
|---|---|
| `GET /healthz` | Liveness |
| `GET /metrics` | Prometheus metrics |
| `GET /api/rooms/:id/text` | Current plain text |
| `GET /api/rooms/:id/timeline` | Number of ops in the history |
| `GET /api/rooms/:id/history?at=N` | Document as of op N |
| `POST /api/rooms/:id/share` | Mint a signed read or write link (requires `--secret`, and a write token for that room) |

## Use the CRDT on its own

`src/core` has no dependencies and no I/O.

```ts
import { Doc } from "./src/core/index.ts";

const alice = new Doc("alice");
const bob = new Doc("bob");

alice.insert(0, "Hello world");
bob.applyRemote(alice.takeUnsent());

alice.insert(5, ",");     // concurrent edits...
bob.insert(11, "!");

const [fromAlice, fromBob] = [alice.takeUnsent(), bob.takeUnsent()];
alice.applyRemote(fromBob);
bob.applyRemote(fromAlice);

console.log(alice.text, alice.text === bob.text); // Hello, world! true
```

## Project layout

```
src/core/      CRDT: sequence (RGA), doc (ops, causal delivery, snapshots), validation, diff
src/server/    room (apply → log → ack), store (WAL, keyframes, recovery), auth, metrics, HTTP + WebSocket
src/client/    SyncClient (outbox, reconnect, resync), textarea binding with caret mapping
web/           the demo app
test/          unit, fuzz, crash and browser tests
bench/         benchmarks
docs/          screenshots and banner sources
```

## Contributing

Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). If you find two replicas that disagree,
a failing fuzz seed is the most useful bug report there is.

If mergeroom helped you understand CRDTs, or you just like it, a ⭐ helps other people find it.

## License

[MIT](LICENSE) © Mohammad Basit
