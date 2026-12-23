# E2E fixtures

- **`stream-2026-12-05.sse` — the real captured provider stream.** Byte-for-byte
  tee of one complete, healthy `render_ui` turn from mimo-v2.6-flash
  (OpenAI-compatible chat completions) through the on-device proxy on
  2026-12-05: 6192 body bytes, 15 `data:` events plus a `: PROCESSING`
  keep-alive, first delta to `[DONE]`. Audited secret-free (no `sk-`, no
  header text; the only long strings are the provider's request/call ids).
  `src/core/agent/captureReplay.test.ts` replays these bytes verbatim
  through the real reader and agent engine in CI — the provider's actual
  chunk sizes, flush positions and key order, not a hand-built shape.
- `local-app.domino` — a small app file for the open-consent spec (a local
  file picked through the file input must open with no confirmation).
- `big-export.domino` — a generated fixture (~88.9 KB): a real definition
  with a built-app `[screens]` embed, the shape whose inline share link
  (~165 KB) crosses the sender's `MAX_SHARE_LINK_CHARS` guard (#115). The
  share spec opens it and asserts the fallback dialog; regenerate with
  `npx vite-node scripts/make-big-export-fixture.ts` (byte-stable).
- `POST /mock-sparse` in `samples/mock-server.mjs` keeps its role as the
  interactive EMULATION (burst count, gap and padding are knobs for the
  browser scenarios). It is not evidence of the real stream — the captured
  file in this folder is.
