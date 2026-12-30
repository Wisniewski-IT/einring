# Aufmass refactor — manual verification checklist

Branch: `aufmass-refactor` (split of the former 1363-line `AufmassPage.tsx` into
`AufmassPage` / `NodeGrid` / `RowEditor` / `cells` / `filters` / `dialogs` / `utils`).

**No UI/UX changes are intended.** This is a pure code-motion refactor — every item
below should behave *identically* to `main`. Use this checklist to confirm parity
before merging; if something differs, that is a regression, not a new feature.

Prereq: run against real Nextcloud data (`pnpm dev`), ideally side-by-side with
`main` (`git worktree` or a second checkout) for anything that looks off.

## Page shell & navigation

- [ ] Page loads: app name as `h2`, base buttons appear, active base is `outlined`, others `text`
- [ ] Loading state shows briefly, then the grid (two-phase: "reading list" spinner → table)
- [ ] On first load the user's role view of the first base auto-opens (non-debug: first matching `roles` entry)
- [ ] Clicking a base button switches the table; label shows base name
- [ ] "Einbauteileliste" button is present but **inert by design** — deliberate placeholder pending client requirements (D82); verify only that it renders, do not expect a click action
- [ ] Error state: failed load shows status + Retry button that refetches
- [ ] Empty app → "empty app" message; table with zero rows → "empty" note inside the table wrap

## Group view switcher (Debug only)

- [ ] Debug OFF: no "view as" select; each NC group sees only its assigned role view
- [ ] Debug ON + group views exist: select appears; switching swaps the grid to that group's sibling view
- [ ] Select items for groups without a view on the current base are disabled

## Grid rendering

- [ ] All columns render; `Pos.Nr.` and `LV-Nummer` always visible even if empty
- [ ] Columns whose cells are all empty/`-`/`*` are auto-hidden
- [ ] Long header/cell text ellipsizes; hover shows full text **only when truncated**
- [ ] Column width capping kicks in only when the table overflows its wrap; resizing the window re-evaluates correctly
- [ ] Footer shows row count + second "add" button (same label as top button)
- [ ] Rows with the `entfällt` check column ticked render struck-through, cells disabled
- [ ] `original` rows: cells are read-only text, delete button disabled
- [ ] Non-monteur views show the "last edit" meta column: editor avatar icon, hover tooltip = name + `YYYY-MM-DD HH:mm`

## Monteur views (Bauelemente / Kanal / Rohr)

- [ ] Bauelemente: each position explodes into per-unit copies — `Verbaut` count checked, rest unchecked; planned (`Anz`) column hidden
- [ ] Bauelemente Verbaut checkbox toggles ±1 via PATCH; pending row shows spinner
- [ ] Kanal/Rohr: positions with empty or `0` planned value are hidden
- [ ] Kanal/Rohr Verbaut cell shows the number + `+` button (no checkbox); Kanal numbers show 2 decimals
- [ ] Rest (computed) column shows value + unit suffix where applicable

## Filters

- [ ] Filter row under headers: numeric input for number/computed columns, text input for Bezeichnung/Pos.Nr./LV-Nummer, multi-select dropdown for columns with ≤10 distinct values, **no filter on `Anz`**
- [ ] Multi-select: badge shows selection count, menu stays open while toggling, empty-string option labeled "empty"
- [ ] Meta (last edit) filter filters by editor name; badge counts selections
- [ ] Filters AND across columns; clearing one restores rows
- [ ] FilterX (clear all) disabled when no filters active, clears everything on click

## Column visibility

- [ ] Eye menu in the last header cell lists columns; Bezeichnung/Raum cannot be hidden
- [ ] Toggling hides/shows immediately; choice persists across reload (localStorage, per login + node)
- [ ] Hidden columns stay hidden after switching base away and back

## Cell editing

- [ ] Text/link cells: focus edits, blur or Enter commits, Escape cancels
- [ ] Number cells: same flow, commits parsed number only when changed
- [ ] Selection cells: dropdown commits the chosen option
- [ ] Check cells: toggle commits immediately
- [ ] Computed / readonly / view-readonly columns render as plain text (not editable)
- [ ] Failed PATCH shows the error banner at the bottom of the grid

## Add row dialog

- [ ] "+ …" button opens dialog (label varies: row / Kanal / Rohr / Bauelement item name)
- [ ] One field per non-computed column — including readonly view columns; computed columns excluded
- [ ] Mandatory fields marked `*`; submit disabled until all filled
- [ ] Field types match column type: number input, selection dropdown, checkbox, text
- [ ] Submit creates the row and closes the dialog; error renders **inside** the dialog
- [ ] Cancel closes; reopening starts with empty values; pending disables buttons

## Delete row

- [ ] Trash icon opens confirm dialog; confirm deletes the row; cancel keeps it
- [ ] Confirm/cancel buttons behave; dialog dismissable via overlay/Escape

## Add amount dialog (Kanal/Rohr monteur `+`)

- [ ] Shows current Verbaut and "available" (planned − verbaut) with unit
- [ ] Accepts comma decimals; unit comes from the row's `Einheit` cell, else per-item default
- [ ] Amount > available turns the field red and appends "exceeded"; >10× available shows 🤯
- [ ] Submit disabled for empty/0/negative/over-limit values
- [ ] Submit PATCHes `Verbaut = current + amount`, closes on success; error inside dialog

## Regression watch-list (things a split can silently break)

- [ ] No layout shift vs `main`: same paddings, column order, sticky/overflow behavior of `.aufmass-table-wrap`
- [ ] `key={node.type:node.id}` remount still resets per-node state (filters, hidden columns) on node switch — hidden columns are keyed per node, filters are not
- [ ] Debug toggle live-switching (`DEBUG_EVENT`) still shows/hides the group select without reload
- [ ] i18n: all labels/tooltips translated in de/en (spot-check `viewAs`, `addAmountTitle`, `exceeded`)
- [ ] No console errors/warnings on load or during the flows above
