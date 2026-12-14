#!/usr/bin/env bash
# Deterministically sync +wit/agents/skills/<domain>/<skill>/ (or ../+wit
# in submodule-only consumers) into .agents/skills/<skill>/ and maintain skills-lock.json.
# Requires Python 3.
# Usage: sync-agent-skills.sh [sync|--check|--check-lock]
set -euo pipefail
mode="${1:-sync}"
case "$mode" in sync|--check|check|--check-lock) ;; *) echo "usage: $0 [sync|--check|--check-lock]" >&2; exit 2;; esac
root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$root"
src="+wit/agents/skills"; dst=".agents/skills"; lock="skills-lock.json"; cfg="skills-domains.json"
if [ ! -d "$src" ] && [ -d "../+wit/agents/skills" ]; then src="../+wit/agents/skills"; fi
if [ ! -d "$src" ]; then
  if [ "$mode" = "sync" ]; then echo "no $src - nothing to do"; exit 0; fi
  echo "no skills found" >&2; exit 1
fi

# Optional per-repo domain filter: skills-domains.json
#   { "version": 1, "include": ["common", "strategy"], "exclude": ["arr"] }
# include empty/absent -> all domains; exclude is always subtracted.
json_list() { # <file> <key> -> newline-separated list entries
  if command -v python >/dev/null 2>&1; then
    python - "$1" "$2" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
v = d.get(sys.argv[2]) or []
if isinstance(v, list):
    print("\n".join(str(i) for i in v))
PY
  elif command -v node >/dev/null 2>&1; then
    node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=d[process.argv[2]]||[];if(Array.isArray(v))console.log(v.join("\n"))' "$1" "$2"
  else
    echo "error: $1 present but neither python nor node is available to parse it" >&2; exit 1
  fi
}

include=() exclude=()
if [ -f "$cfg" ]; then
  while IFS= read -r line; do [ -n "$line" ] && include+=("$line"); done < <(json_list "$cfg" include | tr -d '\r')
  while IFS= read -r line; do [ -n "$line" ] && exclude+=("$line"); done < <(json_list "$cfg" exclude | tr -d '\r')
fi

in_list() { local x="$1"; shift; local i; for i in "$@"; do [ "$i" = "$x" ] && return 0; done; return 1; }

skills=()
while IFS= read -r d; do
  [ -f "$d/SKILL.md" ] || continue
  dom="$(basename "$(dirname "$d")")"
  if [ "${#include[@]}" -gt 0 ] && ! in_list "$dom" "${include[@]}"; then continue; fi
  if [ "${#exclude[@]}" -gt 0 ] && in_list "$dom" "${exclude[@]}"; then continue; fi
  skills+=("$d")
done < <(find "$src" -mindepth 2 -maxdepth 2 -type d | LC_ALL=C sort)

if [ -f "$cfg" ] && [ "${#include[@]}" -gt 0 ]; then
  for inc in "${include[@]}"; do
    [ -d "$src/$inc" ] || echo "warning: $cfg include lists '$inc' but $src/$inc does not exist" >&2
  done
fi

if [ "${#skills[@]}" -eq 0 ]; then
  if [ -f "$cfg" ]; then
    echo "error: $cfg selected no skills — check include/exclude against $src" >&2; exit 1
  fi
  [ "$mode" = "sync" ] && { rm -rf "$dst"; printf '{\n  "version": 1,\n  "source": "%s",\n  "skills": {}\n}\n' "$src" > "$lock"; echo "no skills"; exit 0; }
  [ "$mode" = "--check-lock" ] || { echo "no skills found" >&2; exit 1; }
fi

names=()
for d in "${skills[@]}"; do names+=("$(basename "$d")"); done
dupes=$(printf '%s\n' "${names[@]}" | sort | uniq -d)
[ -z "$dupes" ] || { echo "duplicate skill names: $dupes" >&2; exit 1; }

check_one() {
  local d="$1" name target
  name="$(basename "$d")"; target="$dst/$name"
  [ -d "$target" ] || { echo "missing: $target"; return 1; }
  diff -qr "$d" "$target" >/dev/null 2>&1 || { echo "drift: $target"; return 1; }
}

lock_json() {
  local python
  if command -v python3 >/dev/null 2>&1; then python=python3
  elif command -v python >/dev/null 2>&1; then python=python
  else echo 'error: Python 3 is required to compute the skills lock' >&2; return 1
  fi
  "$python" - "$src" "${skills[@]}" <<'PY'
import hashlib
import json
import os
from pathlib import Path
import sys


# Emulate GNU sha256sum text-mode checksum framing (hash, two spaces, ./name)
# so the digest matches `find | sha256sum -t | sha256sum -t` for LF assets,
# while normalizing CRLF to LF in valid UTF-8 text files first.
def skill_hash(root):
    h = hashlib.sha256()
    files = sorted(
        (p.relative_to(root).as_posix(), p)
        for p in root.rglob('*') if not p.is_symlink() and p.is_file()
    )
    for relative, path in files:
        data = path.read_bytes()
        if b'\0' not in data and b'\r\n' in data:
            try:
                data.decode('utf-8')
            except UnicodeDecodeError:
                pass
            else:
                data = data.replace(b'\r\n', b'\n')
        name = os.fsencode('./' + relative)
        prefix = b''
        if any(c in name for c in (b'\\', b'\n', b'\r')):
            prefix = b'\\'
            name = name.replace(b'\\', b'\\\\').replace(b'\n', b'\\n').replace(b'\r', b'\\r')
        h.update(prefix + hashlib.sha256(data).hexdigest().encode('ascii') + b'  ' + name + b'\n')
    return h.hexdigest()


source, *directories = sys.argv[1:]
lock = {'version': 1, 'source': source,
        'skills': {path.name: skill_hash(path) for path in map(Path, directories)}}
sys.stdout.buffer.write((json.dumps(lock, indent=2, ensure_ascii=False) + '\n').encode('utf-8'))
PY
}

check_lock() {
  local actual expected
  [ -f "$lock" ] || { echo "missing: $lock"; return 1; }
  expected=$(lock_json) || return 1
  actual=$(tr -d '\r' < "$lock") || return 1
  [ "$expected" = "$actual" ] || { echo "drift: $lock"; return 1; }
}

if [ "$mode" = '--check-lock' ]; then
  check_lock
  echo 'skills lock in sync'
  exit 0
fi

if [ "$mode" = "--check" ] || [ "$mode" = "check" ]; then
  fail=0
  for d in "${skills[@]}"; do check_one "$d" || fail=1; done
  if [ -d "$dst" ]; then
    while IFS= read -r extra; do
      n=$(basename "$extra"); printf '%s\n' "${names[@]}" | grep -qx "$n" || { echo "stale: $extra"; fail=1; }
    done < <(find "$dst" -mindepth 1 -maxdepth 1 -type d | sort)
  fi
  check_lock || fail=1
  [ "$fail" -eq 0 ] && echo "skills in sync" || exit 1
  exit 0
fi

expected=$(lock_json)
rm -rf "$dst"; mkdir -p "$dst"
for d in "${skills[@]}"; do cp -a "$d" "$dst/$(basename "$d")"; done
printf '%s\n' "$expected" > "$lock"
echo "synced ${#skills[@]} skills"
