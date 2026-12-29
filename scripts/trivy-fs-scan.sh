#!/usr/bin/env bash
# Usage: trivy-fs-scan.sh — run the enforcing WIT Trivy filesystem scan.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$root"

skip_dirs=(
  .git
  .agents
  +wit
  node_modules
  .next
  coverage
  test-results
  playwright-report
)

if [ -f .gitmodules ]; then
  while IFS= read -r key; do
    path="$(git config -f .gitmodules --get "$key" 2>/dev/null || true)"
    if [ -n "$path" ]; then
      skip_dirs+=("$path")
    fi
  done < <(git config -f .gitmodules --name-only --get-regexp '^submodule\..*\.path$' 2>/dev/null || true)
fi

if [ -f .trivy-skip-dirs ]; then
  while IFS= read -r dir || [ -n "$dir" ]; do
    dir="${dir%$'\r'}"
    case "$dir" in ''|'#'*) continue ;; esac
    skip_dirs+=("$dir")
  done < .trivy-skip-dirs
fi

scan_args=(
  fs
  --scanners vuln,misconfig
  --severity HIGH,CRITICAL
  --ignore-unfixed
  --exit-code 1
  --disable-telemetry
  --no-progress
)

for dir in "${skip_dirs[@]}"; do
  scan_args+=(--skip-dirs "$dir")
done

exec bash "$script_dir/trivy.sh" "${scan_args[@]}" .
