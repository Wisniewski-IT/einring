# Refactor Summary — code-review-nightshift

**Branch:** `nightshift` · **Date:** 2026-12-29 · **Scope:** whole repo, excluding `biti/` (read-only), generated `apps/app/android/`, `.agents/skills/` (generated).

## Overview

Behavior-preserving nightshift run. The baseline was red: `pnpm lint` reported 22 errors and `pnpm typecheck` failed — the GitLab-EinNote feature (`f01475a`) had migrated the BFF, types and `SourceForm` but left `EinnotePage.tsx` half-migrated. Pass 0 finished that wiring and restored a green baseline; Passes 1–5 removed verified dead code, documented missing env vars, stopped 5xx responses echoing raw error messages, deduplicated the blob→objectURL lifecycle into a shared hook, and cleaned up `client.ts`/context providers. No user-visible behavior changed except (a) the previously-broken EinNote GitLab surfaces now work, and (b) unhandled 5xx responses now return `{ error: "internal error" }` instead of the raw `err.message`.

## Passes

| Pass | Commit | Files | +/- | Preservation check | Result |
|---|---|---|---|---|---|
| 0 — baseline repair + EinNote GitLab wiring | `25cc91c` | 16 (page, form, picker, i18n ×4 locales, test; ~9 files format-only via `biome check --write`) | +172/−97 | `pnpm lint`, `pnpm typecheck`, `pnpm test` | all green (332 BFF / 87 app / 1 tokens) |
| 1 — dead code removal | `465fdc8` | `hooks.ts`, `types.ts`, `utilities/ui.ts` (deleted), `einpill/projection.ts` | +2/−116 | grep-verified zero call sites; full gate | green |
| 2 — `.env.example` gap | `b6debea` | `.env.example` | +8 | docs only | n/a |
| 3 — 5xx error echo | `87fa08a` | `app.ts` | +2/−1 | BFF suite (332) — 4xx messages asserted and preserved | green |
| 4 — shared objectURL hooks | `1d2874d` | `api/objectUrl.ts` + 5 call sites | +73/−92 | typecheck + app suite (87) | green |
| 5 — client verb dedup + provider memo | `5b165d5` | `client.ts`, `AuthProvider`, `ThemeProvider` | +47/−43 | lint/typecheck/app suite | green |
| 6 — de-export internal-only + dead types | `4867e55` | 44 files (`apps/bff/src`, `apps/app/src`) | +104/−250 | full-tree reference scan + tsc; de-export unmasked 15 truly dead declarations → deleted | green |
| 7 — `app.test.ts` split | `1d3ad72` | 33 files (29 new test files + `test-utils.ts` + 2 einnote timeouts) | +5300/−5188 | same 332 tests across 43 files | green |

## Findings addressed vs deferred

### Addressed
- **Broken baseline** (lint/typecheck red; half-migrated GitLab EinNote page) — Pass 0.
- **Dead exports** — `useMe`+`keys.me`, 9 `useSchool*` hooks (`DeletePerson`, `SaveLessonType`, `PatchLesson`, `MakeupRequests`, `DeleteHoliday`, `SaveInstrument`, `SaveRental`, `EventParticipants`), `consumptionMilli`/`rationalToNumber`, `utilities/ui.ts` (`cn`; biti ships its own). `SchoolContact` type was stale vs the live `/school/contacts` response — corrected to `{sub, name, kind}`.
- **`.env.example`** — `STATIC_DIR`, `LOG_LEVEL`, `CLAIM_CODE_REQUIRED` were undocumented.
- **5xx info leak** — generic error handler echoed `err.message` on unhandled errors.
- **Duplicated blob→objectURL code** — 6 sites collapsed into `useBlobUrl`/`useObjectUrl`; the shared implementation also fixes a latent leak (fetch resolving after unmount created an object URL that was never revoked).
- **Duplicated JSON verb helpers** + unmemoized context values in Auth/Theme providers.
- **Internal-only exports** — ~130 exported names had zero references outside their defining file; `export` removed. This unmasked 15 genuinely dead declarations (`export` exempts unused code from lint): 14 unused row interfaces in `school/db.ts` + `TranscodeDeps`/`Attendance` — deleted.
- **`app.test.ts` monolith** — 5184 lines split into 29 per-describe files; shared helpers moved to `test-utils.ts`.

### Verified NOT dead / NOT defective (checked, reported for the record)
- `Me`, `SchoolMakeupRequest`, `EinnoteSyncState` and other unimported types mirror live BFF endpoints (types.ts is the wire-shape mirror; `/api/me` is consumed via `fetch` inside `AuthProvider.refresh`).
- All `.catch(() => {})` sites are deliberate cleanup probes (revoke/logout best-effort), not swallowed defects.
- `useApi` is `useMemo`'d — blob-effect dependency arrays are correct; `poll` dep in NextcloudConnect is intentional.
- Hooks-before-early-return order verified in the audited pages; blob object URLs were already revoked (before Pass 4) except the unmount-race noted above.
- Rate limiting exists on nextcloud login-flow routes; NextcloudError/LlmError paths already shaped correctly.

### Deferred (see HANDOFF.md)
- Oversized production modules (`hooks.ts` ~2500, `db.ts` ~1700, `AufmassPage` 1363) — split needs a barrel-vs-direct-import design decision (domain files importing `useApi` from the barrel would create cycles; primitives must be extracted first).
- `/school/contacts` endpoint has no app consumer — possible unfinished feature, not deleted (behavior change).
- `EinDavPage` contact/calendar fetch duplication — larger refactor, low value.

## Validation

| Command | Result |
|---|---|
| `pnpm lint` | 406 files, 0 errors/warnings |
| `pnpm typecheck` | all 3 workspaces clean |
| `NODE_OPTIONS=--experimental-sqlite pnpm --filter @einring/bff test` | 43 files / 332 tests pass |
| `pnpm --filter @einring/app test` | 18 files / 87 tests pass |
| `pnpm --filter @einring/tokens test` | 1 test pass |
| `pnpm build`, Docker, Android, end-to-end | not run here (needs Node ≥23.4 or a deploy host; see HANDOFF) |

Note: on Node 23.0–23.3 the BFF suite requires `NODE_OPTIONS=--experimental-sqlite`; `pnpm test` without it fails with `No such built-in module: node:sqlite` (environment, not code).

## Risk areas for review

1. **`app.ts` error handler (commit `87fa08a`)** — response body for unhandled 5xx changes from `err.message` to `"internal error"`. Clients showing `body.error` for 5xx will see the new string. 4xx/424/502-shaped errors (`NextcloudError`, `LlmError`, validation) are unchanged.
2. **`EinnotePage.tsx` (commit `25cc91c`)** — completed a half-merged feature: GitLab sources render read-only when only GitLab is connected; `connected` = GitHub OR GitLab. Review the dual-connector UX against `+wit/specs/einring/` EinNote spec.
3. **`useBlobUrl` (commit `1d2874d`)** — resets `url` to null on path change (old per-site code kept the previous URL until the next resolved). Affected components now show their loading state during re-fetch instead of a stale image.
4. **`.devin/hooks.v1.json`** — modified in the working tree by tooling, **not part of this run**, left uncommitted on purpose.
5. **einnote test timeouts (commit `1d3ad72`)** — `vi.setConfig({ testTimeout: 30_000 })` on the two real-git einnote suites; they were at the 5s default edge and timed out only under the post-split file parallelism. If CI is slower, the real fix is a global `testTimeout` or fewer parallel workers — revisit if these flake again.

## Open questions / follow-ups
See `HANDOFF.md`.
