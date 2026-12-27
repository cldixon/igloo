#!/bin/sh
# Installs the igloo command: curl -fsSL https://github.com/cldixon/igloo/releases/latest/download/install.sh | sh
#   IGLOO_VERSION=0.3.0     a given version instead of the latest
#   IGLOO_BIN=~/bin         where to put it [default: ~/.local/bin]
set -eu

main() {
  case "$(uname -s)" in
    Darwin) os=macos ;;
    Linux) os=linux ;;
    *) fail "There is no igloo for $(uname -s) yet, only for macOS and Linux." ;;
  esac
  case "$(uname -m)" in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "There is no igloo for $(uname -m) processors yet." ;;
  esac
  name="igloo-$os-$arch"
  bin="${IGLOO_BIN:-$HOME/.local/bin}"
  releases=https://github.com/cldixon/igloo/releases
  if [ -n "${IGLOO_VERSION:-}" ]; then
    from="$releases/download/v${IGLOO_VERSION#v}"
  else
    from="$releases/latest/download"
  fi

  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  echo "Downloading $name"
  curl -fsSL --proto '=https' -o "$tmp/$name.tar.gz" "$from/$name.tar.gz"
  curl -fsSL --proto '=https' -o "$tmp/SHA256SUMS" "$from/SHA256SUMS"
  (
    cd "$tmp"
    grep " $name.tar.gz\$" SHA256SUMS > sum || fail "SHA256SUMS doesn't list $name.tar.gz."
    if command -v sha256sum > /dev/null; then sha256sum -c sum; else shasum -a 256 -c sum; fi
  ) > /dev/null || fail "The download doesn't match its checksum. Nothing was installed."
  tar -xzf "$tmp/$name.tar.gz" -C "$tmp"
  mkdir -p "$bin"
  mv "$tmp/$name/igloo" "$bin/igloo.new"
  chmod 755 "$bin/igloo.new"
  mv "$bin/igloo.new" "$bin/igloo"
  echo "Installed $("$bin/igloo" --version) in $bin"
  case ":$PATH:" in
    *":$bin:"*) ;;
    *) echo "Add it to your PATH: export PATH=\"$bin:\$PATH\"" ;;
  esac
}

fail() {
  echo "$1" >&2
  exit 1
}

main
