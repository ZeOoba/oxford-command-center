# Property Financials v07 port — PR 1 (data first)

Scope ratified by Gabriel in-turn 2026-11-30 ("Phased, data first"). Source of record: the OneDrive
`Property Financials/outputs/2026-11-30_Property-Financials_Dataset_v07.json` and the published
"Property Financials Review" artifact (same embedded data).

## Capability audit (component -> owner)

| Need | Existing owner | Change |
|---|---|---|
| Entity identity | `src/contracts/property-financials.ts`, `config/entities.json` | add 2203-2207 Northwood (monthly, lease-up); 1851 South Club Solar annual -> monthly |
| Monthly rows for screenshot-sourced entities | none (verified: no PM exports for Northwood, PM folder empty; Solar only annual xlsm) | `config/transcribed-monthly.csv` (local-only, monthly-long format) appended by `normalize-raw.ts` via `mergeTranscribedMonthly` |
| Insights with types Lease/Capital/Tax and ids like E5-01 | contract `PfInsight` | widen enum + id regex |
| Curated blocks | `config/curated/*.json` (local-only) | v07 insights (57), data_quality (17), sf (rent roll 2026-11-30) |
| Synthetic stand-ins | `scripts/fixtures/build-synthetic-data.ts` | emit transcribed CSV; drop artifact `xt` |

## Tasks
1. Contract + registry (done) — status.json claim, architect edit acknowledged.
2. `mergeTranscribedMonthly` (TDD) + normalize-raw wiring.
3. Manifest + .gitignore entries; synthetic generator.
4. Real local data in a scratch root: transcribed CSV from the v07 monthly cube (2024-01 on for Solar, 2024-11 on for Northwood), annual-statements.csv minus Solar, v07 curated blocks, reference artifact; rebuild from OneDrive (.xls converted); verify Northwood/Solar periods equal v07 for the six standard periods.
5. Regenerate fixtures/synthetic; update tests for the 12-entity set (Northwood no longer excluded).
6. `npm run gate`; promote real data to the canonical checkout after merge; `golden:ratify`.

## Out of scope (later PRs)
`xt` views (rent roll MTM, debt, insurance, bid board, action queue), `normalization`/`noi_norm`
(refute-gated), `TTMNov26`, `sepich_buildings`, `latest_pl_specs`, Solar 2021-2023 months (v07 holds
no category-level months before 2024), account-level movers for the two transcribed entities.
