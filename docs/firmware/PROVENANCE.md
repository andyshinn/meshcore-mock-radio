# Vendored MeshCore firmware sources

Read-only copies of upstream firmware, kept so implementation and tests can cite
firmware behaviour precisely (`file:line`). **Nothing here is compiled, linted, or
imported.** Do not edit; re-vendor instead.

Upstream: <https://github.com/meshcore-dev/MeshCore>
Pinned tag: `companion-v1.18.0` = `repeater-v1.18.0` = `room-server-v1.18.0`
Commit: `81dbae592ffad40b4212bc0b37e82b38da08f4bc` (FIRMWARE_VER_CODE 14, "v1.18.0")
Vendored: 2026-11-27

Older profile reference: `companion-v1.17.1` = `d92964352441e53b93e8667b802e04f6e072b39e`
(not vendored; diff upstream with `git diff companion-v1.17.1 companion-v1.18.0 -- <path>`).

File naming: upstream path with the leading `src/` or `examples/` dropped and `/`
replaced by `-`, e.g. `examples/simple_repeater/MyMesh.cpp` → `simple_repeater-MyMesh.cpp`,
`src/helpers/CommonCLI.cpp` → `helpers-CommonCLI.cpp`, `lib/ed25519/sign.c` → `lib-ed25519-sign.c`.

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

## Re-vendoring

```sh
T=companion-v1.18.0   # new tag
git -C /path/to/MeshCore show "$T:examples/simple_repeater/MyMesh.cpp" > docs/firmware/simple_repeater-MyMesh.cpp
# ...repeat per row above, then update the tag/commit lines.
```

Line citations in `src/` and `tests/` comments refer to these copies; re-vendoring shifts them.
