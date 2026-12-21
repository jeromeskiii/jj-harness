#!/usr/bin/env bash
# Install the pinned jj release used by CI and publish. Single source of truth for the version and
# checksums, so macOS and Linux cannot drift and a new jj release cannot turn CI red by itself.
# To bump: change JJ_VERSION and both checksums (shasum -a 256 of the release tarballs).
set -euo pipefail

JJ_VERSION='0.48.0'

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    target='x86_64-unknown-linux-musl'
    sha256='8b9f6a597d9c06a6e12cc4462438ce0b19c8bf493344423f8d66a099601ffd2e'
    ;;
  Darwin-arm64)
    target='aarch64-apple-darwin'
    sha256='b07c08bb399066b4997322f368a2b55c0cac904e20027a2cd8ba0dbbcca65ede'
    ;;
  *)
    echo "install-jj.sh: unsupported platform $(uname -s)-$(uname -m)" >&2
    exit 1
    ;;
esac

url="https://github.com/jj-vcs/jj/releases/download/v${JJ_VERSION}/jj-v${JJ_VERSION}-${target}.tar.gz"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "Installing $url"
curl -fsSL --retry 3 -o "$tmp/jj.tar.gz" "$url"
echo "${sha256}  ${tmp}/jj.tar.gz" | shasum -a 256 -c -
tar -xzf "$tmp/jj.tar.gz" -C "$tmp"
sudo install -m 0755 "$tmp/jj" /usr/local/bin/jj

jj --version
test "$(jj --version | awk '{print $2}' | cut -d- -f1)" = "$JJ_VERSION"
