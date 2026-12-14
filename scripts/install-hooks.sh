#!/usr/bin/env bash
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
cd "$root"
src="$root/scripts/hooks/pre-commit"
gitdir="$(cd "$(git rev-parse --git-common-dir)" && pwd)"
dst_dir="$gitdir/hooks"
dst="$dst_dir/pre-commit"

if [ -e "$dst" ] && ! grep -q -e 'wit-secret-scan-hook' -e 'arr-secret-scan-hook' "$dst" 2>/dev/null; then
  echo "existing pre-commit hook is not WIT-managed; leaving $dst unchanged" >&2
  exit 0
fi
if [ -e "$dst" ] && cmp -s "$src" "$dst"; then
  exit 0
fi
mkdir -p "$dst_dir"
cp "$src" "$dst"
chmod +x "$dst"
echo "installed pre-commit secret scan hook"
