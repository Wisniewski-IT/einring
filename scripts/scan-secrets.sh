#!/usr/bin/env bash
# Usage: scan-secrets.sh [staged|history] [extra betterleaks flags]
set -euo pipefail

VERSION='1.10.1'
mode="${1:-staged}"
case "$mode" in
  staged|history) [ $# -eq 0 ] || shift ;;
  *) echo "usage: $0 [staged|history] [extra betterleaks flags]" >&2; exit 2 ;;
esac

root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$root"

case "$(uname -s)" in
  Linux*) os=linux ;;
  Darwin*) os=darwin ;;
  MINGW*|MSYS*|CYGWIN*) os=windows ;;
  *) echo "unsupported OS: $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac
platform="${os}-${arch}"

case "$platform" in
  darwin-arm64) expected='ca91eb3b006f15478411f235b5e2712fb15cea74f6701ebadc2364efe0af1403' ;;
  darwin-x64) expected='1ae2e3885d161918d8ad2e911e205e73f0d9ffba52c85b38126586c52d355ef4' ;;
  linux-arm64) expected='62a63199f9f61a6b5e5a6f58f048493db20fbc8c770014f4d903a4d97886e1bf' ;;
  linux-x64) expected='c174b42d7aa60caf58c0c3e555c0e4bed01fe6b0d99a412bce777b5af4ce913e' ;;
  windows-arm64) expected='f93d26dfc7b939f967c74e3f908b44faec1b1cb6ffb29c75c0a1d7e713ab8f70' ;;
  windows-x64) expected='53d4b37635a999992fb8e1d79f8215279315cbb3b4139314289b69407e79143d' ;;
esac

exe=''
archive_ext='tar.gz'
if [ "$os" = windows ]; then
  exe='.exe'
  archive_ext='zip'
fi
asset="betterleaks_${VERSION}_${os}_${arch}.${archive_ext}"
cache_root="${BETTERLEAKS_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/betterleaks}"
bin_dir="$cache_root/$VERSION/$platform"
bin="$bin_dir/betterleaks$exe"

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$1"
  elif command -v python >/dev/null 2>&1; then
    python -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$1"
  else
    echo 'sha256sum, shasum or Python is required to verify Betterleaks' >&2
    exit 1
  fi
}

extract_archive() {
  mkdir -p "$2"
  if [ "$archive_ext" = zip ]; then
    if command -v unzip >/dev/null 2>&1; then
      unzip -q "$1" -d "$2"
    elif command -v python3 >/dev/null 2>&1; then
      python3 -m zipfile -e "$1" "$2"
    elif command -v python >/dev/null 2>&1; then
      python -m zipfile -e "$1" "$2"
    else
      echo 'unzip or Python is required to unpack Betterleaks' >&2
      exit 1
    fi
  else
    tar -xzf "$1" -C "$2"
  fi
}

if [ ! -f "$bin" ]; then
  command -v curl >/dev/null 2>&1 || { echo 'curl is required to download Betterleaks' >&2; exit 1; }
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/betterleaks.XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT
  url="https://github.com/betterleaks/betterleaks/releases/download/v${VERSION}/${asset}"
  echo "downloading Betterleaks $VERSION ($platform)" >&2
  curl -fsSL --retry 3 -o "$tmp/$asset" "$url"
  actual="$(sha256_file "$tmp/$asset")"
  if [ "$actual" != "$expected" ]; then
    echo "Betterleaks checksum mismatch for $asset" >&2
    echo "expected: $expected" >&2
    echo "actual:   $actual" >&2
    exit 1
  fi
  extract_archive "$tmp/$asset" "$tmp/extract"
  mkdir -p "$bin_dir"
  if [ ! -f "$bin" ]; then
    if mv "$tmp/extract/betterleaks$exe" "$bin" 2>/dev/null; then
      chmod +x "$bin"
    elif [ ! -f "$bin" ]; then
      echo "failed to install Betterleaks at $bin" >&2
      exit 1
    fi
  fi
  rm -rf "$tmp"
  trap - EXIT
fi

actual_version="$("$bin" version 2>/dev/null | tr -d '\r' | tail -n 1)"
if [ "$actual_version" != "$VERSION" ]; then
  echo "Betterleaks version mismatch at $bin: expected $VERSION, got $actual_version" >&2
  exit 1
fi

config_args=()
if [ -f .betterleaks.toml ]; then
  config_args=(--config .betterleaks.toml)
fi

if [ "$mode" = staged ]; then
  "$bin" git --pre-commit --staged --redact --no-banner --no-color --verbose \
    --gitleaks-ignore-path .betterleaksignore "${config_args[@]}" "$@" .
else
  "$bin" git --redact --no-banner --no-color --verbose \
    --gitleaks-ignore-path .betterleaksignore "${config_args[@]}" "$@" .
fi
