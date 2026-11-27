# meshcore.js over TCP

[`tcp.test.ts`](tcp.test.ts) connects `@liamcottle/meshcore.js`'s own `TCPConnection` to `radio.listen({ tcp: 0 })`
(companion serial framing) — no adapter — and runs self info, contacts, an inbound DM (`MSG_WAITING` →
`SYNC_NEXT_MESSAGE`) and an outbound DM confirmed by `SEND_CONFIRMED`. meshcore.js uses real timers and sockets,
so the world runs on the real clock with a 20 ms hop latency.

Run it from the repository root: `pnpm exec vitest run --config examples/vitest.config.ts meshcorejs`.
In your own project, import from `@andyshinn/meshcore-mock-radio/vitest` instead of `../../src/…`.
