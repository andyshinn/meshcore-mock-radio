# `meshcore-mock-radio serve`

Run a scenario file and expose the mock radio to real clients — an app under development, a WiFi-radio client,
a packet inspector — over TCP (companion serial framing, like a WiFi radio) and/or WebSocket.

```sh
npx meshcore-mock-radio serve examples/scenarios/busy-channel.yaml --tcp 5000 --ws 8765
```

```
step 1/5 channelPost {"from":"alice","channel":"Public","text":"hi"}
listening tcp://127.0.0.1:5000 ws://127.0.0.1:8765/
type 'help' for commands, 'quit' to exit
step 2/5 wait "5s"
…
```

- The clock is **real** by default (`--clock virtual` runs the steps instantly; `wait` commands then advance time).
- `--tcp 0` / `--ws 0` pick free ports; `--host 0.0.0.0` listens on every interface.
- `--loop` restarts the steps when they finish (real clock only, and the steps need a `wait` > 0); `--on-air` prints
  every transmission; `--quiet` hides the frame log. A long-running server keeps the newest 10 000 frame-log,
  on-air and warning entries.
- `--ws-framing serial` wraps WebSocket messages in the serial framing for bridges that expect it.
- Ctrl-C, SIGTERM or `quit` closes everything (a second Ctrl-C exits at once). Ctrl-D closes it on a terminal; when
  stdin is piped, redirected or already at EOF (`serve … &` in a script, CI, `docker run` without `-i`), its end only
  stops command input and the server keeps running. Invalid scenarios print every validation issue with its line and
  column and exit with code 1.

The scenario format (nodes, links, steps) is in [../scenarios](../scenarios); point your editor at
`schema/scenario.schema.json` (the files carry a `yaml-language-server` comment) for completion.

## Poking the mesh from stdin

While it runs, type commands (quote text with spaces; `help` lists them all):

```
nodes                              # radio, alice, hill with ids and keys
dm alice "hello there"             # Alice DMs the radio
post alice Public "anyone around?" # channel post
advert hill zerohop                # zero-hop advert from the repeater
offline hill for 30s               # take the repeater down for 30 s
cli hill "neighbors" "-none-"      # override a repeater CLI reply (none = no reply, to test timeouts)
cli hill "ver" "v1" delay 45s      # answer late: the reply lands 45 s (+600 ms) after the command
reboot hill
frames 10                          # the last 10 decoded companion frames
status
```

## Connecting a client

```ts
// meshcore-ts
import { MeshCoreSession, Transports } from '@andyshinn/meshcore-ts';
const transport = Transports.createTcp({ host: '127.0.0.1', port: 5000 });
await transport.connect();
new MeshCoreSession({ transport }).start();

// meshcore.js
import { TCPConnection } from '@liamcottle/meshcore.js';
const conn = new TCPConnection('127.0.0.1', 5000);
await conn.connect();
```

## The same server from a test runner

The test adapters start `serve` on ephemeral ports for you (real clock; TCP and WebSocket unless you name one):

```ts
// vitest.global-setup.ts — vitest.config.ts: test: { globalSetup: ['./vitest.global-setup.ts'] }
import { createGlobalSetup } from '@andyshinn/meshcore-mock-radio/vitest';
export default createGlobalSetup('e2e/scenarios/busy-channel.yaml');

// in a test
import { injectMockRadio } from '@andyshinn/meshcore-mock-radio/vitest';
const { host, tcpPort, wsUrl } = injectMockRadio();
```

```ts
// Playwright: one server per worker, closed when the worker ends
import { test, expect } from '@andyshinn/meshcore-mock-radio/playwright';
test.use({ mockRadioScenario: 'e2e/scenarios/busy-channel.yaml' });

test('chat', async ({ page, mockRadio }) => {
  await page.goto(`/connect?tcp=${mockRadio.tcpPort}`); // the app connects: pushes only go to connected clients
  await mockRadio.exec('dm alice "hi"'); // the stdin grammar, programmatically: this only queues the DM
  await mockRadio.radio.waitForPush('MSG_WAITING', undefined, { since: 'now' }); // lands after alice's 2 hops
});
```

`exec` returns as soon as the DM is on air; on the real clock it reaches the radio after its hops (two here,
about 600 ms), so wait for the push instead of checking the frame log right away. The middle of this test runs, with
a meshcore-ts session standing in for the page, in [serve.test.ts](serve.test.ts).
