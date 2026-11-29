#!/usr/bin/env bash
# Pack smoke test (DESIGN §13): pack the package the way npm would publish it, install the
# tarball into a throwaway npm project, and check what a consumer actually gets:
#   - ESM `import` of ".", "./vitest", "./playwright", "./scenario.schema.json" and "./package.json"
#     (the package is ESM-only); the schema file ships and matches the root SCENARIO_SCHEMA
#   - a scenario parses, builds a world and plays from the installed root entry
#   - type declarations resolve for an ESM consumer (when tsc is available)
#   - the `meshcore-mock-radio` bin runs (`--help`, `--version`)
#
# vitest and @playwright/test are optional peers and are deliberately NOT installed. The
# "./vitest" and "./playwright" subpaths must always resolve; if loading one fails only because
# its own peer is missing, that counts as a pass (the adapter may import its runner at top level).
#
# Usage: scripts/pack-smoke.sh            (builds first if dist/ is missing)
#        KEEP_SMOKE_DIR=1 scripts/pack-smoke.sh   (leave the temp project behind for debugging)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PKG_NAME="$(node -p "require('$ROOT/package.json').name")"
BIN_NAME="meshcore-mock-radio"

TMPBASE="${TMPDIR:-/tmp}"
WORK="$(mktemp -d "${TMPBASE%/}/mcmr-pack-smoke.XXXXXX")"
cleanup() {
  if [[ "${KEEP_SMOKE_DIR:-}" == "1" ]]; then
    echo "pack-smoke: kept $WORK"
  else
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT

step() { printf '\n==> %s\n' "$*"; }

cd "$ROOT"
step "Building"
pnpm build

step "Packing $PKG_NAME"
pnpm pack --pack-destination "$WORK" >/dev/null
TARBALL="$(ls "$WORK"/*.tgz)"
echo "tarball: $(basename "$TARBALL")"
# List once and grep the captured text: `tar | grep -q` under pipefail fails on Linux when grep exits at the
# first match and tar dies of SIGPIPE (exit 141) writing the rest of the listing.
CONTENTS="$(tar -tzf "$TARBALL")"
sed 's/^/  /' <<<"$CONTENTS"
for f in package/schema/scenario.schema.json package/dist/index.js package/dist/vitest.js package/dist/playwright.js package/dist/cli.js; do
  grep -qx "$f" <<<"$CONTENTS" || { echo "pack-smoke: $f missing from the tarball" >&2; exit 1; }
done
echo "ok   tarball has the schema and every entry point"
# src/ does not ship, so declaration maps (../../src/*.ts) could never resolve for a consumer.
if grep -q '\.d\.ts\.map$' <<<"$CONTENTS"; then
  echo "pack-smoke: the tarball ships .d.ts.map files pointing at src/, which is not published" >&2
  exit 1
fi
# The shared library chunk is named for what it is (vite.config.ts), not after an arbitrary member module.
if grep -q '^package/dist/chunks/serve\.js$' <<<"$CONTENTS"; then
  echo "pack-smoke: the shared chunk is still named after src/serve (dist/chunks/serve.js)" >&2
  exit 1
fi
echo "ok   no unresolvable declaration maps; no misnamed shared chunk"

step "Installing tarball into a fresh npm project"
APP="$WORK/app"
mkdir -p "$APP"
cd "$APP"
cat >package.json <<'JSON'
{ "name": "mcmr-pack-smoke", "version": "0.0.0", "private": true }
JSON
npm install --no-audit --no-fund --no-package-lock --loglevel=error "$TARBALL"

for peer in vitest @playwright/test; do
  if [[ -e "node_modules/$peer" ]]; then
    echo "pack-smoke: optional peer '$peer' was installed; the no-peer check would be meaningless" >&2
    exit 1
  fi
done

step "ESM import"
cat >esm.mjs <<JS
const PKG = '$PKG_NAME';
const PEERS = { './vitest': 'vitest', './playwright': '@playwright/test' };
let failed = false;

const root = await import(PKG);
const pkgJson = await import(PKG + '/package.json', { with: { type: 'json' } });
if (pkgJson.default.name !== PKG) throw new Error('./package.json export mismatch');
console.log('ok   ./package.json');
// The build inlines package.json's version (vite.config.ts define), so a release's \`pnpm version <tag>\` reaches it.
if (root.VERSION !== pkgJson.default.version) {
  throw new Error('root VERSION ' + root.VERSION + ' != package.json version ' + pkgJson.default.version);
}
console.log('ok   . (VERSION=' + root.VERSION + ', ' + Object.keys(root).length + ' exports)');

const schema = (await import(PKG + '/scenario.schema.json', { with: { type: 'json' } })).default;
if (schema.\$id !== root.SCENARIO_SCHEMA_ID) throw new Error('./scenario.schema.json \$id mismatch: ' + schema.\$id);
if (JSON.stringify(schema) !== JSON.stringify(root.SCENARIO_SCHEMA)) throw new Error('./scenario.schema.json is stale');
console.log('ok   ./scenario.schema.json (' + schema.\$id + ')');

const file = root.parseScenario(
  'seed: 1\nnodes:\n  - { id: alice, type: companion, name: Alice }\nlinks: [[radio, alice]]\n' +
    'radio: { name: Base, knows: [alice] }\nsteps:\n  - dm: { from: alice, text: hi }\n  - wait: 2s\n',
  { filename: 'smoke.yaml' },
);
const sw = root.createWorldFromScenario(file);
await sw.play();
const queued = sw.radio.state.offlineQueue.length;
await sw.world.stop();
if (queued !== 1) throw new Error('scenario smoke: expected the DM in the offline queue, got ' + queued);
console.log('ok   parseScenario → createWorldFromScenario → play');

for (const [sub, peer] of Object.entries(PEERS)) {
  const id = PKG + sub.slice(1);
  import.meta.resolve(id);
  try {
    const mod = await import(id);
    console.log('ok   ' + sub + ' (' + Object.keys(mod).join(', ') + ')');
  } catch (e) {
    const missingPeer = e && e.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes("'" + peer + "'");
    if (missingPeer) {
      console.log('ok   ' + sub + ' (resolves; needs optional peer ' + peer + ')');
    } else {
      failed = true;
      console.error('FAIL ' + sub + ': ' + (e && e.stack ? e.stack : e));
    }
  }
}
if (failed) process.exit(1);
JS
node esm.mjs


TSC="$ROOT/node_modules/.bin/tsc"
if [[ -x "$TSC" ]]; then
  step "Type resolution (ESM consumer, moduleResolution node16)"
  write_tsconfig() {
    cat >tsconfig.json <<JSON
{
  "compilerOptions": {
    "module": "node16",
    "moduleResolution": "node16",
    "target": "ES2022",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": false,
    "types": ["node"]
  },
  "files": ["$1"]
}
JSON
  }
  # skipLibCheck stays off so broken .d.ts in the tarball fails here; node built-in types come
  # from the repo's @types/node (the declarations reference node:net, node:stream, ...).
  mkdir -p node_modules/@types
  if [[ -d "$ROOT/node_modules/@types/node" && ! -e node_modules/@types/node ]]; then
    ln -s "$ROOT/node_modules/@types/node" node_modules/@types/node
  fi

  # 1. the root entry type-checks without either optional peer installed
  cat >types-root.mts <<TS
import { VERSION, createWorld, parseScenario, serve, type ScenarioFile, type ServeHandle } from '$PKG_NAME';
export const v: string = VERSION;
export const fns = [createWorld, parseScenario, serve];
export type T = [ScenarioFile, ServeHandle];
TS
  write_tsconfig types-root.mts
  "$TSC" -p tsconfig.json
  echo "ok   root declarations resolve without the optional peers"

  # 2. the adapters' declarations name their peer's types: link the repo's copies in (resolved through
  #    their real paths, so their own dependencies come from the repo's store) and check the subpaths
  ln -s "$ROOT/node_modules/vitest" node_modules/vitest
  mkdir -p node_modules/@playwright
  ln -s "$ROOT/node_modules/@playwright/test" node_modules/@playwright/test
  cat >types-esm.mts <<TS
import { VERSION } from '$PKG_NAME';
import { createMockRadioTest, installMatchers, type MockRadioFixtures } from '$PKG_NAME/vitest';
import { test as pwTest, type MockRadioServer } from '$PKG_NAME/playwright';
export const v: string = VERSION;
export const fns = [createMockRadioTest, installMatchers, pwTest];
export type T = [MockRadioFixtures, MockRadioServer];
TS
  write_tsconfig types-esm.mts
  "$TSC" -p tsconfig.json
  echo "ok   ./vitest and ./playwright declarations resolve for an ESM (.mts) consumer with the peers present"
else
  echo "pack-smoke: $TSC not found, skipping type resolution check"
fi

step "CLI via npx"
HELP_OUT="$(npx --no-install "$BIN_NAME" --help)"
# shellcheck disable=SC2001 # indent multi-line output
sed 's/^/  /' <<<"$HELP_OUT"
grep -q "Usage: $BIN_NAME" <<<"$HELP_OUT" || { echo "pack-smoke: --help output missing usage line" >&2; exit 1; }
VERSION_OUT="$(npx --no-install "$BIN_NAME" --version)"
PKG_VERSION="$(node -p "require('./node_modules/$PKG_NAME/package.json').version")"
[[ "$VERSION_OUT" == "$PKG_VERSION" ]] || {
  echo "pack-smoke: --version printed '$VERSION_OUT', package.json says '$PKG_VERSION'" >&2
  exit 1
}
echo "ok   $BIN_NAME --help / --version ($VERSION_OUT)"

step "pack smoke test passed"
