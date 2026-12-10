# MeshCore firmware sources (fetched on demand)

The upstream firmware that `fw:` / `fw-1.19:` comment cites in `src/` and `tests/` refer to. The sources are
**not checked in**: fetch them when you need to read a cite, re-derive the test fixtures or diff a release.
Nothing in the build or the published package uses them, and `pnpm test` runs without them.

```sh
pnpm firmware:fetch                                # from raw.githubusercontent.com, pinned by commit SHA
MESHCORE_DIR=/path/to/MeshCore pnpm firmware:fetch # from a local clone (git show <commit>:<path>)
pnpm firmware:fetch --check                        # only verify an already-fetched tree
```

`scripts/fetch-firmware.sh` writes every file listed in [`sources.tsv`](sources.tsv) (local path, upstream commit,
upstream path — the one machine-readable mapping) and checks the result against [`SHA256SUMS`](SHA256SUMS). The
checksums were taken from the copies that used to be vendored here, so a fetched tree is byte-identical to them and
every cite keeps its line. The fetched files are git-ignored; only this file, `sources.tsv` and `SHA256SUMS` are tracked.

Upstream: <https://github.com/meshcore-dev/MeshCore>

| Cite | Local directory | Tag (= repeater-, room-server- tag of the same version) | Commit |
|---|---|---|---|
| `fw: <file>:<line>` | `docs/firmware/` | `companion-v1.18.0` (FIRMWARE_VER_CODE 14, "v1.18.0") | `81dbae592ffad40b4212bc0b37e82b38da08f4bc` |
| `fw-1.19: <file>:<line>` | `docs/firmware/v1.19.0/` | `companion-v1.19.0` (FIRMWARE_VER_CODE 14, "v1.19.0") | `a2921870ce519bc05db29e1a8aa6d717ba19624c` |

The v1.19.0 tag is annotated: `55a952c70d9a887488d1b8fad7bf7d5ca06813eb` is the tag object, `a2921870…` the commit it
points at (`git rev-parse companion-v1.19.0^{commit}`).

`fw:` keeps meaning the v1.18.0 tree and `fw-1.19:` the v1.19.0 tree, so existing cites never move. Code that 1.19
did not change keeps its `fw:` cite; code that 1.19 changed or added cites `fw-1.19:` (and `fw:` for the 1.18
behaviour). Default profile `fw-1.19` (docs/IMPLEMENTATION.md).

Older profile reference: `companion-v1.17.1` = `d92964352441e53b93e8667b802e04f6e072b39e`
(not fetched; diff upstream with `git diff companion-v1.17.1 companion-v1.18.0 -- <path>`).

## Test fixtures

Two tests check the code against facts extracted from these sources: `tests/codec/coverage.test.ts` (the
`CMD_` / `RESP_` / `PUSH_CODE_` defines of `companion_radio-MyMesh.cpp`) and `tests/world/repeater/cli-catalog.test.ts`
(every CLI keyword of CommonCLI, simple_repeater, CommonGpsPrefs and CommonRadioPrefs). They read the committed
`tests/fixtures/firmware/*.json`, which `pnpm firmware:fixtures` (`scripts/gen-firmware-fixtures.ts`) derives from a
fetched tree. With a tree present, `tests/meta/firmware-fixtures.test.ts` verifies the checksums and fails when a
fixture is stale; without one it is skipped.

## File naming

Local name = upstream path with the leading `src/` or `examples/` dropped and `/` replaced by `-`, e.g.
`examples/simple_repeater/MyMesh.cpp` → `simple_repeater-MyMesh.cpp`, `src/helpers/CommonCLI.cpp` →
`helpers-CommonCLI.cpp`, `lib/ed25519/sign.c` → `lib-ed25519-sign.c`, `docs/cli_commands.md` → `docs-cli_commands.md`.
`sources.tsv` is authoritative; the tables below document it.

### v1.18.0 (`docs/firmware/`); `v1.19.0/` has the same names except as noted below

| Local file | Upstream path |
|---|---|
| `Dispatcher.cpp` | `src/Dispatcher.cpp` |
| `Dispatcher.h` | `src/Dispatcher.h` |
| `Identity.cpp` | `src/Identity.cpp` |
| `Identity.h` | `src/Identity.h` |
| `Mesh.cpp` | `src/Mesh.cpp` |
| `Mesh.h` | `src/Mesh.h` |
| `MeshCore.h` | `src/MeshCore.h` |
| `Packet.cpp` | `src/Packet.cpp` |
| `Packet.h` | `src/Packet.h` |
| `Utils.cpp` | `src/Utils.cpp` |
| `Utils.h` | `src/Utils.h` |
| `companion_radio-DataStore.cpp` | `examples/companion_radio/DataStore.cpp` |
| `companion_radio-MyMesh.cpp` | `examples/companion_radio/MyMesh.cpp` |
| `companion_radio-MyMesh.h` | `examples/companion_radio/MyMesh.h` |
| `companion_radio-NodePrefs.h` | `examples/companion_radio/NodePrefs.h` |
| `companion_radio-main.cpp` | `examples/companion_radio/main.cpp` |
| `helpers-AdvertDataHelpers.cpp` | `src/helpers/AdvertDataHelpers.cpp` |
| `helpers-AdvertDataHelpers.h` | `src/helpers/AdvertDataHelpers.h` |
| `helpers-ArduinoSerialInterface.cpp` | `src/helpers/ArduinoSerialInterface.cpp` |
| `helpers-ArduinoSerialInterface.h` | `src/helpers/ArduinoSerialInterface.h` |
| `helpers-BaseChatMesh.cpp` | `src/helpers/BaseChatMesh.cpp` |
| `helpers-BaseChatMesh.h` | `src/helpers/BaseChatMesh.h` |
| `helpers-ChannelDetails.h` | `src/helpers/ChannelDetails.h` |
| `helpers-ClientACL.cpp` | `src/helpers/ClientACL.cpp` |
| `helpers-ClientACL.h` | `src/helpers/ClientACL.h` |
| `helpers-CommonCLI.cpp` | `src/helpers/CommonCLI.cpp` |
| `helpers-CommonCLI.h` | `src/helpers/CommonCLI.h` |
| `helpers-ContactInfo.h` | `src/helpers/ContactInfo.h` |
| `helpers-IdentityStore.h` | `src/helpers/IdentityStore.h` |
| `helpers-RegionMap.cpp` | `src/helpers/RegionMap.cpp` |
| `helpers-RegionMap.h` | `src/helpers/RegionMap.h` |
| `helpers-SensorManager.h` | `src/helpers/SensorManager.h` |
| `helpers-StatsFormatHelper.h` | `src/helpers/StatsFormatHelper.h` |
| `helpers-TxtDataHelpers.h` | `src/helpers/TxtDataHelpers.h` |
| `helpers-sensors-LPPDataHelpers.h` | `src/helpers/sensors/LPPDataHelpers.h` |
| `lib-ed25519-key_exchange.c` | `lib/ed25519/key_exchange.c` |
| `lib-ed25519-keypair.c` | `lib/ed25519/keypair.c` |
| `lib-ed25519-sign.c` | `lib/ed25519/sign.c` |
| `lib-ed25519-verify.c` | `lib/ed25519/verify.c` |
| `simple_repeater-MyMesh.cpp` | `examples/simple_repeater/MyMesh.cpp` |
| `simple_repeater-MyMesh.h` | `examples/simple_repeater/MyMesh.h` |
| `simple_repeater-main.cpp` | `examples/simple_repeater/main.cpp` |
| `simple_room_server-MyMesh.cpp` | `examples/simple_room_server/MyMesh.cpp` |
| `simple_room_server-MyMesh.h` | `examples/simple_room_server/MyMesh.h` |
| `simple_sensor-SensorMesh.cpp` | `examples/simple_sensor/SensorMesh.cpp` |
| `simple_sensor-SensorMesh.h` | `examples/simple_sensor/SensorMesh.h` |

### Files in `v1.19.0/` with no v1.18.0 counterpart

| Local file | Upstream path |
|---|---|
| `helpers-CompanionNodePrefs.h` | `src/helpers/CompanionNodePrefs.h` (was `examples/companion_radio/NodePrefs.h`) |
| `helpers-CommonGpsPrefs.cpp` / `.h` | `src/helpers/CommonGpsPrefs.cpp` / `.h` (new in 1.19) |
| `helpers-CommonRadioPrefs.cpp` / `.h` | `src/helpers/CommonRadioPrefs.cpp` / `.h` |
| `helpers-GPSLocHelper.h` | `src/helpers/GPSLocHelper.h` |
| `helpers-MeshEventListener.h` | `src/helpers/MeshEventListener.h` (new in 1.19) |
| `helpers-ReplyEchoGuard.h` | `src/helpers/ReplyEchoGuard.h` (new in 1.19) |
| `helpers-RoutingPolicy.h` | `src/helpers/RoutingPolicy.h` |
| `helpers-UTF8Helpers.h` | `src/helpers/UTF8Helpers.h` |
| `helpers-sensors-LocationProvider.h` | `src/helpers/sensors/LocationProvider.h` |
| `docs-cli_commands.md` | `docs/cli_commands.md` |
| `docs-companion_cli.md` | `docs/companion_cli.md` (new in 1.19) |

Not in `v1.19.0/`: `companion_radio-NodePrefs.h` (moved to `helpers-CompanionNodePrefs.h`).

## Moving to a new tag

Do not re-pin an existing directory: that shifts every cite. Add a new directory (e.g. `v1.20.0/`) with its own rows
in `sources.tsv` and a new cite prefix, fetch it with `MESHCORE_DIR` or the raw URLs, append its checksums
(`(cd docs/firmware && shasum -a 256 v1.20.0/*) >> SHA256SUMS`), then `pnpm firmware:fixtures` if the tests should cover it.
