# Update a repository's managed files from +wit/common/templates/common/ and
# the forge-specific CI templates under +wit/common/templates/ci/.
#
# Managed set (copied verbatim, overwrite allowed):
#   .gitattributes, .coderabbit.yaml, .devin/, scripts/
#   CI, by origin host: github.com -> .github/workflows/ (ci/github),
#   anything else -> .gitlab-ci.yml + scripts/ensure-gitlab-schedules.ps1
#   (ci/gitlab). The non-matching CI files are deleted.
# Everything else in the template (README, AGENTS.md, .gitignore, +intent,
# knowledge, +team, .vscode, .obsidian) is repo-specific and is NOT touched.
# AGENTS.md is repo-specific, but scripts/check-repo-structure.py verifies the
# baseline rules (e.g. the Git Bash /dev/null rule) instead of overwriting it.
# (.devin/ holds hooks the agent platform executes at session start - it must
# stay reconciled with the template, not drift per repo.)
#
# Usage (inside the target repo, on your persona branch):
#   scripts\update-from-templates.ps1            # report diffs, copy files, stage
#   scripts\update-from-templates.ps1 -Commit    # also commit + push persona branch
param([switch]$Commit)

$ErrorActionPreference = 'Stop'
$repo = git rev-parse --show-toplevel
Push-Location $repo
try {
    $wit = Join-Path $repo '+wit'
    if (-not (Test-Path $wit)) { $wit = Join-Path (Join-Path $repo '..') '+wit' }
    $tpl = Join-Path $wit 'common/templates/common'
    if (-not (Test-Path $tpl)) { throw "template tree not found at $tpl - is +wit checked out in this repo or its parent?" }

    # CI host follows origin: github.com -> github, everything else -> gitlab
    $origin = git remote get-url origin 2>$null
    $ciHost = 'gitlab'
    if ($origin -match 'github') { $ciHost = 'github' }
    elseif (-not $origin) { Write-Output "note: no origin remote - defaulting to gitlab CI templates" }
    $ciTpl = Join-Path (Split-Path $tpl -Parent) "ci/$ciHost"
    if (-not (Test-Path $ciTpl)) { throw "CI template tree not found at $ciTpl" }
    Write-Output "CI templates: $ciHost (origin: $origin)"

    $changed = @()
    $paths = @()
    foreach ($t in @('scripts', '.gitattributes', '.coderabbit.yaml', '.devin')) {
        $src = Join-Path $tpl $t
        $dst = Join-Path $repo $t
        if (-not (Test-Path $src)) { continue }
        if (Test-Path $src -PathType Container) {
            New-Item -ItemType Directory -Force -Path $dst | Out-Null
            Copy-Item (Join-Path $src '*') $dst -Recurse -Force
        } else {
            Copy-Item $src $dst -Force
        }
        $changed += $t
        $paths += $t
    }

    # host-specific CI tree: copy each top-level entry (.github/, .gitlab-ci.yml,
    # scripts/) into the repo root so the layout matches the target repo
    Get-ChildItem -Force $ciTpl | ForEach-Object {
        Copy-Item $_.FullName $repo -Recurse -Force
        $changed += $_.Name
        $paths += $_.Name
    }

    # remove the CI that does not match the detected host
    if ($ciHost -eq 'github') {
        foreach ($f in @('.gitlab-ci.yml', 'scripts\ensure-gitlab-schedules.ps1')) {
            if (Test-Path (Join-Path $repo $f)) {
                Remove-Item (Join-Path $repo $f) -Force
                $changed += "removed $f"
                $paths += ($f -replace '\\', '/')
            }
        }
    } else {
        if (Test-Path (Join-Path $repo '.github')) {
            Remove-Item (Join-Path $repo '.github') -Recurse -Force
            $changed += 'removed .github'
            $paths += '.github'
        }
    }

    if (-not $changed) { throw "no managed files found in $tpl" }
    git add -A -- $paths
    $pending = git status --porcelain -- $paths
    if ($pending) {
        Write-Output "updated managed files: $($changed -join ', ')"
        Write-Output ($pending | Out-String)
        if ($Commit) {
            git commit -q -m "managed files: update from +wit/common/templates (update-from-templates)"
            git push -q origin HEAD
            Write-Output "committed and pushed"
        } else {
            Write-Output "staged - commit or run with -Commit"
        }
    } else {
        Write-Output "already up to date"
    }
} finally { Pop-Location }
