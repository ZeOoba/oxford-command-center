# Closed-deal variance loop — design

**Date:** 2026-12-17 · **Lane:** L3 build · **Doctrine:** `acquisition-underwriting/references/outcome-feedback-and-backtest.md` (closed-deal variance review, v4.33)
**Status:** design for build; nothing here changes a weight, floor, or governor constant.

## Purpose

The doctrine already says what to compare: at 12, 24 and 36 months after each close, underwritten vs actual, one row per line per deal, source-tagged, `[DATA-GAP]` never estimated, routed to Gabriel when the same sign exceeds 20% on 3 or more closed deals. The workbook `BackTestDataset_Portfolio_<MMDDYYYY>.xlsx` (`Variance_Review`, rows 21+, 13 lines per deal) already holds the delta, delta % and ROUTE formulas.

Two things were missing, and this build supplies both:

1. **The underwritten side is lost.** No ORA underwriting survives for 10 of 13 closed deals (Data_Gaps #2/#3). Deals 14 and later must never lose it, so the baseline is frozen at close, append-only.
2. **The actual side is gathered by hand** (Data_Gaps #1, #4, #6, #7). The warehouse holds P&L and tax, which an extractor reads and emits as the `Actual` and `Actual source` cells. Insurance and capex-by-system are `DATA-GAP` by the 2026-12-18 rulings (no per-building insurance allocation; capex rows carry no system tag), with a row count or the capex total in the note.

## Non-goals

- No second comparison engine. Delta, delta % and ROUTE stay workbook formulas. The extractor never computes a routing verdict and never proposes a weight or default change.
- No write to the workbook. Output is a CSV in the workbook's column order for a human or a supervised session to paste.
- No estimation. A missing actual is `DATA-GAP`; a basis that is not the doctrine's basis is tagged, never silently converted.
- No back-fill of a baseline from realized results (hindsight). A baseline row records where its figure came from and when it was frozen.

## Data model — `040_deal_underwriting_baseline.sql` (additive)

`deal_underwriting_baseline`, append-only (triggers abort UPDATE and DELETE; a correction is a higher `revision`, with a reason):

| column | note |
|---|---|
| `deal_key` | stable key, e.g. the workbook Deal ID |
| `property_id` | → `property_master(id)`; NULL allowed for multi-building deals keyed at deal level |
| `line` | one of the 13 line labels below |
| `revision` | 1.. ; the variance review always uses revision 1 (the at-close figure); later revisions are disclosed in the row's source note and never substituted (ruling 2026-12-17, Gabriel) |
| `underwritten_value`, `unit` | numeric; unit from the workbook's column G (`$/yr`, `%`, `months`, `$/SF`) |
| `close_date`, `close_date_source` | explicit; **never** read from `property_master.acquisition_date` (Recon lists five conflicting close dates) |
| `source` | at-close document and locator (UNDERWRITE workbook tab/cell, IC memo section) |
| `frozen_at`, `frozen_by`, `revision_reason` | provenance |

`UNIQUE(deal_key, line, revision)`. No governor or constant is stored here.

## Lines (exact workbook labels)

Stabilized NOI · Reassessed property tax (vs State Reassessment Matrix) · Insurance · CapEx: roof · CapEx: paving · CapEx: HVAC · CapEx: doors · CapEx: electrical · Downtime per rollover · Renewal rate · TI/LC per lease · Credit loss · Market rent achieved at rollover (vs growth input)

**Coverage this build:**

| Line | Actual source | Tier |
|---|---|---|
| Stabilized NOI | `propertyPeriodMetrics` (existing NOI definition: `isNoiIncomeClass` / `isOpex`, `selectCoherentBatch`) — 100% basis | 1 |
| Reassessed property tax | `property_tax_assessments.annual_tax_billed` for the tax year | 1 |
| Insurance | always `DATA-GAP` (ruling 2026-12-18: the register keys premiums by policy line with no per-building allocation, so a building total cannot be proven); the note carries the count of in-year register rows. A policy-to-building allocation would restore the line | 1 |
| CapEx by system (5 lines) | ledger `capex` rows, always `DATA-GAP` (ruling 2026-12-18: ledger capex rows carry no system tag and account names cannot prove a system total); total capex for the year goes in the note. A PCA-register or account-to-system mapping would restore the lines | 1 |
| Downtime, renewal rate, TI/LC, credit loss, market rent at rollover | `lease_events` / `lease_facts` semantics not yet verified for these lines | 2 — emitted as `DATA-GAP` with the reason, never guessed |

## Period alignment (the load-bearing decision)

The real ledger holds full calendar years (`grain=year`) plus one YTD period, not trailing-12-month series. The doctrine wants "the 12 months ending at the review mark". The extractor therefore:

1. Takes the full post-close calendar year nearest the review mark (within six months, measured in days; a tie goes to the earlier year), never a YTD period, and only when the import batch really runs Jan 1 to Dec 31.
2. Records the offset in months between that period end and the mark, in the source cell: `FY2025 (offset -3 mo from mark)`.
3. Refuses a period that starts before the close date (a pre-close year is not post-close actuals) → `DATA-GAP: no full post-close year`.
4. Never prorates, annualizes a YTD, or mixes accounting bases within a line.

An offset beyond ±6 months emits `DATA-GAP` rather than a stretched comparison.

## Review marks

12/24/36 months after the revision-1 baseline's `close_date` (the deal spec is built from revision 1, never a later revision); the latest mark crossed by the as-of date is the review mark (workbook column E). `reviewMarks()` also reports the next mark per deal so a scheduled task can fire on it (the two newest deals cross their first mark in January 2027). Registering that task stays Gabriel's call, via `register-scheduled-task`.

## Modules

- `server/warehouse/deal-baseline.ts` — `freezeBaseline`, `originalBaseline` (revision 1, what the review reads), `reviseBaseline`, Zod row schema in `src/contracts/`.
- `server/warehouse/variance-periods.ts` — pure date logic: `reviewMarks`, `selectActualPeriod`.
- `server/warehouse/variance-actuals.ts` — `buildVarianceRows`; DB reads only via passed-in `WarehouseDb`.
- `scripts/variance-extract.ts` — CLI: `--as-of`, `--deals <json>`, `--db`, `--out`, `--force`; writes the CSV and prints a DATA-GAP summary. Read-only against the warehouse.

## Tests (vitest, in-memory SQLite)

Immutability (UPDATE/DELETE abort; revision supersedes), line vocabulary, review-mark arithmetic including month-end close dates, period selection (pre-close refusal, offset tagging, ±6 cutoff, YTD never selected), NOI parity with `propertyPeriodMetrics`, tax windows, DATA-GAP propagation, CSV column order against the workbook header, and an assertion that the extractor never opens the DB writable.

## Gate and review

`server/**` and `scripts/**` are default-deny for `check:refute`: this needs a `refute-financial-change` run and a `Refute-Reviewed: wf_…` trailer before merge. That workflow needs Gabriel's opt-in to launch; it is not started by this build.

## Open items for Gabriel

1. Close dates for the five deals whose sources conflict (Recon) must be recorded in the baseline with a source before their review marks mean anything.
2. Whether Tier 2 lines should stay `DATA-GAP` this cycle or get their own `lease_events` semantics pass.
3. Registering the 12/24/36 trigger task.
