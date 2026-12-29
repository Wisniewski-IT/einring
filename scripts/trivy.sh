#!/usr/bin/env bash
# Usage: trivy.sh <trivy command and flags>
set -euo pipefail

VERSION='0.77.0'

if [ $# -eq 0 ]; then
  echo "usage: $0 <trivy command and flags>" >&2
  exit 2
fi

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
  darwin-arm64) asset_platform='macOS-ARM64'; expected='83a0ed9b360e31c07b9bdfed3dadea01136f83fbe3b7f6f57112b2aa033783c5' ;;
  darwin-x64) asset_platform='macOS-64bit'; expected='80418b41b3371b2013a28d438f6051e0d430ba6619a71efb4bcb423b367fdfd7' ;;
  linux-arm64) asset_platform='Linux-ARM64'; expected='fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595' ;;
  linux-x64) asset_platform='Linux-64bit'; expected='c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6' ;;
  windows-arm64) echo "Trivy $VERSION has no windows-arm64 release asset" >&2; exit 1 ;;
  windows-x64) asset_platform='windows-64bit'; expected='a9edb7f1fa8cc1617368dc9012a949448f37e0649f3995028bf15d0915115ceb' ;;
esac

exe=''
archive_ext='tar.gz'
if [ "$os" = windows ]; then
  exe='.exe'
  archive_ext='zip'
fi
asset="trivy_${VERSION}_${asset_platform}.${archive_ext}"
cache_root="${TRIVY_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/trivy}"
bin_dir="$cache_root/$VERSION/$platform"
bin="$bin_dir/trivy$exe"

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
    echo 'sha256sum, shasum or Python is required to verify Trivy' >&2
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
      echo 'unzip or Python is required to unpack Trivy' >&2
      exit 1
    fi
  else
    tar -xzf "$1" -C "$2"
  fi
}

if [ ! -f "$bin" ]; then
  command -v curl >/dev/null 2>&1 || { echo 'curl is required to download Trivy' >&2; exit 1; }
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/trivy.XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT
  url="https://github.com/aquasecurity/trivy/releases/download/v${VERSION}/${asset}"
  echo "downloading Trivy $VERSION ($platform)" >&2
  curl -fsSL --retry 3 -o "$tmp/$asset" "$url"
  actual="$(sha256_file "$tmp/$asset")"
  if [ "$actual" != "$expected" ]; then
    echo "Trivy checksum mismatch for $asset" >&2
    echo "expected: $expected" >&2
    echo "actual:   $actual" >&2
    exit 1
  fi
  extract_archive "$tmp/$asset" "$tmp/extract"
  mkdir -p "$bin_dir"
  if [ ! -f "$bin" ]; then
    tmp_bin="$bin_dir/.trivy-download.$$"
    if mv "$tmp/extract/trivy$exe" "$tmp_bin" 2>/dev/null; then
      chmod +x "$tmp_bin"
      mv -n "$tmp_bin" "$bin" 2>/dev/null || true
      rm -f "$tmp_bin"
    fi
    if [ ! -f "$bin" ]; then
      echo "failed to install Trivy at $bin" >&2
      exit 1
    fi
  fi
  rm -rf "$tmp"
  trap - EXIT
fi

actual_version="$("$bin" version 2>/dev/null | tr -d '\r' | sed -n 's/^Version: //p' | head -n 1)"
if [ "$actual_version" != "$VERSION" ]; then
  echo "Trivy version mismatch at $bin: expected $VERSION, got $actual_version" >&2
  exit 1
fi

export TRIVY_DISABLE_TELEMETRY=true
exec "$bin" "$@"
