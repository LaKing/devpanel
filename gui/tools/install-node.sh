#!/usr/bin/env bash
# The Node the panel runs on: one major, pinned here, for hosts whose own `node` is older.
#
#   tools/install-node.sh --path   print the node to run the panel with; exit 1 when there is none
#   tools/install-node.sh          install the pinned Node beside the system's one (needs root)
#
# `node` on PATH wins when it is new enough. The pinned copy is the official build from nodejs.org, checked
# against the sha256 below. It is owned by root, because the capability to bind port 443 is set on the file:
# a copy its user can change would hand that capability to whatever replaces it. The system's `node` stays as it is.
set -euo pipefail
umask 022

NODE_MAJOR=26
NODE_VERSION=26.15.1
SHA256_x64=1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd
SHA256_arm64=445cbe20f8dd106dabd470c81bcb0f7758684dac81dc2b68dffcb8af6de927b5
BASE=/usr/local/lib/devpanel-node
PINNED="$BASE/v$NODE_VERSION/bin/node"

say () { printf '\033[36m==>\033[0m %s\n' "$*"; }
die () { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

new_enough () {
  local version
  version="$("$1" --version 2>/dev/null)" || return 1
  version="${version#v}"; version="${version%%.*}"
  [[ "$version" =~ ^[0-9]+$ ]] && (( version >= NODE_MAJOR ))
}

if [[ "${1:-}" == --path ]]; then
  own="$(command -v node || true)"
  # The capability lives on the real file, and that is what the unit has to exec.
  if [[ -n "$own" ]] && new_enough "$own"; then readlink -f "$own"; exit 0; fi
  if new_enough "$PINNED"; then printf '%s\n' "$PINNED"; exit 0; fi
  exit 1
fi
[[ $# -eq 0 ]] || die "unknown argument '$1' (expected --path or none)"
[[ "$(id -u)" -eq 0 ]] || die "installing Node needs root"
command -v setcap >/dev/null || die "setcap is required (libcap)"

if ! new_enough "$PINNED"; then
  case "$(uname -m)" in
    x86_64) arch=x64; sum="$SHA256_x64" ;;
    aarch64) arch=arm64; sum="$SHA256_arm64" ;;
    *) die "no pinned Node for $(uname -m); install Node $NODE_MAJOR yourself and put it on PATH" ;;
  esac
  name="node-v$NODE_VERSION-linux-$arch"
  install -d -m 0755 "$BASE"
  # Unpacked beside its final place, so it appears there whole or not at all.
  work="$(mktemp -d -p "$BASE" .install.XXXXXX)"
  trap 'rm -rf -- "$work"' EXIT
  say "downloading $name"
  curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 --max-time 300 -o "$work/node.tar.gz" "https://nodejs.org/dist/v$NODE_VERSION/$name.tar.gz"
  printf '%s  %s\n' "$sum" "$work/node.tar.gz" | sha256sum -c --quiet - || die "checksum mismatch, nothing was installed"
  tar -xzf "$work/node.tar.gz" -C "$work" --no-same-owner
  new_enough "$work/$name/bin/node" || die "the downloaded Node does not run on this host"
  rm -rf -- "${BASE:?}/v$NODE_VERSION"
  mv "$work/$name" "$BASE/v$NODE_VERSION"
fi
setcap cap_net_bind_service=+ep "$PINNED"
say "$PINNED ($("$PINNED" --version)) may bind port 443"
