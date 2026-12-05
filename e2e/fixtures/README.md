# E2E fixtures

TODO(capture-fixture): the render_ui stream replay fixture is not here yet.
The real bytes are not captured yet — the next device session tees the real
provider stream through the local proxy and writes it here as `sse.sse`
(next to `local-app.domino`); a replay spec will then read those bytes
verbatim and feed them to the agent loop, so CI exercises the provider's
actual chunk sizes and key order, not a hand-built shape.

Until that file exists, `POST /mock-sparse` in `samples/mock-server.mjs`
emulates the OBSERVED shape (large bursts, model key order, padded state) —
emulation, not evidence. Do not read the mock as proof of the real stream.
