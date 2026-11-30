#!/usr/bin/env bash
#
# release-tree.sh <dir> — fill <dir> with what the `release` branch ships:
# the entrypoints and the built dist/index.js, under a package.json without
# dependencies (the bundle already carries them). Run from the repo root
# after `bun run build`. Keeps <dir>/.git, replaces everything else.
#
set -euo pipefail
dir=${1:?usage: scripts/release-tree.sh <dir>}
[[ -f dist/index.js ]] || { echo "dist/index.js missing: run bun run build" >&2; exit 1; }
find "$dir" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
mkdir -p "$dir/dist"
cp opencode-claude.js server.js README.md CHANGELOG.md LICENSE "$dir/"
cp dist/index.js "$dir/dist/"
node -e '
const pkg = require("./package.json");
for (const key of ["scripts", "dependencies", "devDependencies", "files", "publishConfig"]) delete pkg[key];
process.stdout.write(JSON.stringify(pkg, null, 2) + "\n");
' > "$dir/package.json"
