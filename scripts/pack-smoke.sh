#!/usr/bin/env bash
# Pack smoke test (DESIGN §13): pack the package the way npm would publish it, install the
# tarball into a throwaway npm project, and check what a consumer actually gets:
#   - ESM `import` of ".", "./vitest", "./playwright" and "./package.json" (the package is ESM-only)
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
tar -tzf "$TARBALL" | sed 's/^/  /'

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
if (typeof root.VERSION !== 'string') throw new Error('root export VERSION missing');
console.log('ok   . (VERSION=' + root.VERSION + ', ' + Object.keys(root).length + ' exports)');

const pkgJson = await import(PKG + '/package.json', { with: { type: 'json' } });
if (pkgJson.default.name !== PKG) throw new Error('./package.json export mismatch');
console.log('ok   ./package.json');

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
  cat >types-esm.mts <<TS
import { VERSION } from '$PKG_NAME';
import * as vitest from '$PKG_NAME/vitest';
import * as playwright from '$PKG_NAME/playwright';
export const v: string = VERSION;
export const subpaths = [vitest, playwright];
TS
  cat >tsconfig.json <<'JSON'
{
  "compilerOptions": {
    "module": "node16",
    "moduleResolution": "node16",
    "target": "ES2022",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": false,
    "types": []
  },
  "files": ["types-esm.mts"]
}
JSON
  # skipLibCheck stays off so broken .d.ts in the tarball fails here; node built-in types come
  # from the repo's @types/node if the declarations reference them.
  mkdir -p node_modules/@types
  if [[ -d "$ROOT/node_modules/@types/node" && ! -e node_modules/@types/node ]]; then
    ln -s "$ROOT/node_modules/@types/node" node_modules/@types/node
    sed -i.bak 's/"types": \[\]/"types": ["node"]/' tsconfig.json && rm -f tsconfig.json.bak
  fi
  "$TSC" -p tsconfig.json
  echo "ok   declarations resolve for an ESM (.mts) consumer"
else
  echo "pack-smoke: $TSC not found, skipping type resolution check"
fi

step "CLI via npx"
HELP_OUT="$(npx --no-install "$BIN_NAME" --help)"
# shellcheck disable=SC2001 # indent multi-line output
sed 's/^/  /' <<<"$HELP_OUT"
grep -q "Usage: $BIN_NAME" <<<"$HELP_OUT" || { echo "pack-smoke: --help output missing usage line" >&2; exit 1; }
VERSION_OUT="$(npx --no-install "$BIN_NAME" --version)"
[[ -n "$VERSION_OUT" ]] || { echo "pack-smoke: --version printed nothing" >&2; exit 1; }
echo "ok   $BIN_NAME --help / --version ($VERSION_OUT)"

step "pack smoke test passed"
