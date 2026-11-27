# meshcore-mock-radio

A scriptable fake [MeshCore](https://github.com/meshcore-dev/MeshCore) **companion radio** with a simulated mesh, for TypeScript tests.

A client connects to it the way it connects to a real radio, sends companion-protocol commands, and gets back the frames and pushes the firmware would send. Behind the radio sits a small simulated **world** of other nodes (companions, repeaters, room servers, sensors) that send adverts, channel posts and DMs, and answer requests, including the full remote-admin surface of a repeater. Scenarios script that world on a clock you control.

- **Real bytes.** RX-log pushes carry genuine, encrypted, signed on-air packets, so packet inspectors and decryption are testable too.
- **Firmware is the authority.** Byte layouts, constants and reply strings are checked against MeshCore firmware source (v1.18.0 by default) and cited line by line.
- **Client-agnostic.** Works with [meshcore-ts](https://github.com/andyshinn/meshcore-ts), meshcore.js or a hand-rolled client, over in-process, TCP and WebSocket transports.
- **Deterministic.** One seed and a virtual clock give the same frame log every run.

```
pnpm add -D @andyshinn/meshcore-mock-radio
```

> [!NOTE]
> Node-only (22+). Not a firmware emulator and no RF physics: links are a simple graph with hop counts and SNR/RSSI.

## Status

**Pre-release.** The package is being built milestone by milestone; nothing below is stable yet, and nothing is published to npm. See [docs/DESIGN.md](docs/DESIGN.md) for the full design and milestone plan, and [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) for contributor conventions.

## Quick start

> [!WARNING]
> API in progress. This is the target shape from the design (§8), not working code yet.

```ts
import { createWorld } from '@andyshinn/meshcore-mock-radio';

const world = createWorld({ seed: 42, clock: 'virtual' });

const radio = world.radio({ name: 'Base', channels: [{ name: 'Public' }] });
const alice = world.companion({ name: 'Alice' });
const rpt = world.repeater({ name: 'Hilltop', password: 'hunter2' });

world.link(radio, rpt, { snr: 9.5, rssi: -72 });
world.link(rpt, alice, { snr: 4.0, rssi: -101 });
radio.knows(alice, rpt); // pre-seed contacts, as if their adverts were heard

// Hand this to your client: { send, onData, onStateChange, getState }
const transport = radio.connectInProcess();

await world.play((s) =>
  s
    .channelPost({ from: alice, channel: 'Public', text: 'hi' })
    .wait('5s')
    .dm({ from: alice, text: 'psst' })
    .advert({ from: rpt }),
);

await radio.expectCommand('SEND_TXT_MSG', { text: 'hello' });
const status = await radio.waitForPush('STATUS_RESPONSE');
```

Planned extras: Vitest fixtures and matchers (`@andyshinn/meshcore-mock-radio/vitest`), a Playwright fixture (`/playwright`), YAML scenario files with a JSON Schema, and a CLI:

```
npx meshcore-mock-radio serve scenarios/busy-channel.yaml --tcp 5000 --ws 8765
```

## Development

```
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
pnpm pack:smoke   # pack, install the tarball into a temp project, import the ESM entry points, run the bin
```

Releases are published to npm from a GitHub Release by CI (OIDC trusted publishing with provenance).

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for credits to MeshCore and other prior art.
