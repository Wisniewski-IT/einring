# HANDOFF — code-review-nightshift leftovers

Everything deferred or unverifiable from the `nightshift` run (see `REFACTOR_SUMMARY.md` for what landed).

## Validations that need another environment

| Check | Command | Why not here |
|---|---|---|
| Production build | `pnpm tokens:build && pnpm build` | not exercised locally in this run; run on Node ≥23.4 (or ≥22.13 LTS) to also clear the engine warning |
| Full suite without flag | `pnpm test` | Node here is 23.1.0; BFF tests need `NODE_OPTIONS=--experimental-sqlite` below 23.4 — verify flag-free on a supported runtime |
| Docker deploy | `make deploy` | needs Docker |
| Android sync/build | `pnpm --filter @einring/app android:sync` | needs `JAVA_HOME` + `ANDROID_HOME` |
| Embedded/MDM flows | manual | `AuthProvider` embedded paths were only statically reviewed |

## Prioritized deferred findings (Impact / Risk / Effort — act where I > R+E/2)

| # | Finding | I | R | E | Verdict | Notes |
|---|---|---|---|---|---|---|
| D1 | `/school/contacts` endpoint + `SchoolContact` type have **no app consumer** | 3 | 2 | 4 | defer — decision needed | Unfinished feature or dead endpoint? If dead: remove route + handler + type. If in-flight: `MessagesView` compose probably wants a recipient picker. The type was fixed to `{sub, name, kind}` (was stale). |
| D2 | Oversized production modules | 5 | 4 | 8 | defer — needs a design decision | `app.test.ts` done (`1d3ad72`). Remaining: `api/hooks.ts` (~2500 — domain files can't import `useApi`/`keys` from the barrel or they cycle; extract `api/core.ts` primitives first, then decide barrel re-export vs direct-import migration), `db.ts` (~1700, per-module migration extraction), `AufmassPage.tsx` (1363). |
| D4 | `EinDavPage` contact/calendar fetch duplication | 3 | 2 | 4 | not recommended | Shared param-object queries; dedup would obscure the two DAV dialects. |

## Residual risks / things a reviewer should look at first

1. `app.ts` — unhandled 5xx now return `{ error: "internal error" }`. Any external client scraping `body.error` on 500s sees a change (was `err.message`). This is the intended security fix; confirm no app code keys user messaging off 5xx `error` strings (app code uses `ApiError.body`, checked for the common surfaces — a second pass is cheap insurance).
2. `EinnotePage.tsx` Pass-0 wiring — the spec source is `+wit/specs/einring/` (EinNote GitLab sources); verify read-only GitLab UX and the `gitlabSource` strings in all four locales match intent.
3. `.devin/hooks.v1.json` — modified in working tree by the Devin runtime during the run; deliberately uncommitted.
4. `.env.example` additions mirror `config.ts` defaults — if `CLAIM_CODE_REQUIRED` semantics change, keep the comment in sync.

## Open questions (for later evaluation)

- Should `/school/contacts` get its compose-UI consumer or be removed? (D1)
- Is a shared `types.ts` extraction planned? The mirror-convention means unused wire types are kept — that's why `Me`/`SchoolMakeupRequest`/`SchoolContact` survived the dead-code pass.
- `consumptionMilli` was deleted as dead — confirm no external tooling/scripts call it (it was `export`ed, though the BFF is only ever run as the server binary).
- De-export pass (`4867e55`): if any external script/MCP surface imported BFF internals by path (unlikely — BFF is a server binary), those imports now fail; only `apps/app/src/api/types.ts` was kept fully exported as the deliberate wire-shape mirror.
- Node runtime: repo pins `>=22.13 <23 || >=23.4 <25`; this machine runs 23.1.0 (unsupported middle band). Tests pass with the flag, but a supported runtime should re-verify.
- Aufmass "Einbauteileliste" button is a deliberate placeholder pending client requirements (D82) — do not implement or remove until the client spec arrives.
