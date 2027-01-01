#!/usr/bin/env bash
# Pack the hardened dist, install the tarball into a scratch prefix and verify the installed `jjh` bin.
# The tarball is left in <dest-dir> so a caller (publish) can ship exactly the artifact that was verified.
# usage: scripts/verify-pack.sh <dest-dir>
set -euo pipefail

dest="${1:?usage: verify-pack.sh <dest-dir>}"
mkdir -p "$dest"
tarball=$(npm pack --pack-destination "$dest" --silent)

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/install" "$tmp/ws"
npm --prefix "$tmp/install" install --no-save "$dest/$tarball" --silent
jjh="$tmp/install/node_modules/.bin/jjh"

test "$("$jjh" --version)" = "jjh $(node -p "require('./package.json').version")"
"$jjh" tools
"$jjh" theme list --config none >/dev/null
"$jjh" demo --config none --width 80 >/dev/null
"$jjh" replay --fixture "$tmp/install/node_modules/jj-harness/fixtures/week1-hello.jsonl" --workspace "$tmp/ws" --yes --json | tail -n 1
grep -q "hello world" "$tmp/ws/hello.txt"
node scripts/verify-packaged-cli.mjs "$jjh"
echo "verified $dest/$tarball"
