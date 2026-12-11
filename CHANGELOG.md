# Changelog

## 0.1.0 — 2026-12-12

First release.

- Sequence CRDT (RGA) with run-length encoded operations, snapshots and causal delivery
- WebSocket sync server with a group-committed write-ahead log, keyframes and crash recovery
- Offline editing: edits queue, resend exactly once and merge on reconnect
- Presence: live carets and selections anchored to characters, not offsets
- Time travel: replay any prefix of a document's history, restore as a new edit
- Signed room tokens with read/write roles; rate limits and size limits
- Browser demo, Prometheus metrics, benchmarks, 70+ tests including `kill -9` recovery
