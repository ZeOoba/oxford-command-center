# Database Schema — Oxford Command Center

**Status:** Architecture lock file — schema changes MUST go through the migration system. Never use `CREATE TABLE IF NOT EXISTS` to add columns or indexes. Add a new numbered `.sql` file in `server/warehouse/migrations/`.

**Migration runner:** `server/warehouse/migrate.ts`
**Migration files:** `server/warehouse/migrations/*.sql` (applied in numeric order)
**DB path:** `process.env.WAREHOUSE_DB ?? 'data/warehouse/finance.sqlite'`
**Pragmas:** `journal_mode = WAL`, `foreign_keys = ON`

---

## Migration History

| # | File | Description |
|---|------|-------------|
| 001 | `001_initial.sql` | Full warehouse schema (all 5 tables + indexes) |
| 002 | `002_parser_version.sql` | `import_batches`: adds `parser_version INTEGER NOT NULL DEFAULT 0` — enables re-derive on parser upgrade without re-ingest |
| 003 | `003_capital_config.sql` | New tables: `capital_config` (governor version history, seed v1) + `calibration_log` (parameter-change audit trail) |
| 004 | `004_occupancy.sql` | New table: `property_occupancy` — per-property occupancy time-series snapshots (workbook-sourced, separate from P&L spine) |
| 005 | `005_calibration.sql` | New tables: `calibration_inputs_version`, `calibration_verdict`, `calibration_outcome` — 40-year score-vs-outcome feedback loop scaffold |
| 006 | `006_lease_terms.sql` | New table: `lease_terms` — per-tenant lease data (rent schedule, renewal options, diligence notes) for forward cash-flow modeling |
| 007 | `007_acq_candidates.sql` | New tables: `acq_candidates`, `acq_source_batches`, `acq_score_inputs`, `acq_scores` — Acquisition Intelligence Engine (Phase 4) |
| 008 | `008_insurance_policies.sql` | New table: `property_insurance_policies` — insurance policy snapshots (Phase 5) |
| 009 | `009_debt_positions.sql` | New table: `debt_positions` — borrower-side debt snapshots (lender-side excluded); raw terms never reach client |
| 010 | `010_debt_scores.sql` | New table: `debt_scores` — persisted debt-score output (DSCR, LTV, signal, band) for trend tracking |
| 011 | `011_lease_events.sql` | New table: `lease_events` — lease lifecycle events (vacate/commence) enabling days-vacant-to-leased velocity metric |
| 012 | `012_prospect_demand.sql` | New table: `prospect_demand_events` — external demand signals (showings, inquiries, LOIs, tours); source='manual' today, 'outlook' future |
| 013 | `013_market_series.sql` | New table: `market_series` — per-cluster market data time series (vacancy, rent growth, cap rates) |
| 014 | `014_recommendations.sql` | New table: `recommendations` — capital-action recommendations (buy/hold/sell/refinance/improve) with confidence and reasons |
| 015 | `015_hurdle_rate.sql` | `capital_config`: adds `hurdle_rate_pct`, `hurdle_rate_ratification`, `hurdle_rate_ratified_by`, `hurdle_rate_ratified_date` columns |
| 016 | `016_property_onboarding.sql` | New table: `property_onboarding` — per-property PM system + authoritative source config (Phase 5 W4) |
| 017a | `017_market_series_constraints.sql` | `market_series`: adds unique index `ux_market_series_tuple (cluster, as_of, source, metric)` — deferred from migration 013 |
| 017b | `017_ratify_hurdle_rate.sql` | `capital_config`: stamps hurdle-rate ratification (`ratified` / Gabriel Goldberg / 2026-06-22) on latest config row |
| 018 | `018_recommendations_constraints.sql` | `recommendations`: table-recreate to add `CHECK (expected_return_pct BETWEEN -1.0 AND 5.0)`, `CHECK (timeline_months > 0)`, and unique index `ux_recommendations_versioned (property_id, as_of, inputs_version)` |
| 019 | `019_account_mappings_period.sql` | `account_mappings`: adds `period TEXT` (nullable). NULL = unscoped (all periods); non-null = scoped to a specific year string (e.g. `'2025'`). Enables period-scoped one-time exclusions (H4: FVC 2025 cell-tower easement). `resolveMapping()` applies `AND (period IS NULL OR period = ?)` when caller passes a period. |
| 020 | `020_property_tax.sql` | New tables: `property_tax_assessments` (per property/tax_year assessment snapshot: assessed value, assessment ratio, millage rate, annual tax billed) + `tax_appeals` (appeal lifecycle: draft/filed/hearing/won/lost/withdrawn, estimated + realized annual savings) |
| 021 | `021_recommendation_feedback.sql` | New table: `recommendation_feedback` — append-only human accept/dismiss decisions on insight/alert/allocation subjects (no UPDATE path; a changed mind is a new row) |
| 022 | `022_insurance_loss_events.sql` | New table: `insurance_loss_events` — broker loss-run history (ships empty until broker data arrives); `property_insurance_policies`: adds `deductible`, `coverage_limit` (nullable, additive) |
| 024 | `024_property_master_content_hash.sql` | `property_master`: adds `content_hash TEXT` (nullable, additive). `seedPropertyMaster()` now hashes each row's data fields and only bumps `updated_at` when the hash actually changes, fixing `updated_at` previously being stamped to `datetime('now')` on every backfill run regardless of whether any data changed (a batch-sync signature, not a real edit-tracking column) |
| 025 | `025_acq_hubspot_sync_content_hash.sql` | `acq_candidates`: adds `content_hash TEXT` (nullable, additive). `syncHubSpotPipeline()`'s upsert now hashes each deal's synced (address, status) and only bumps `updated_at` when the hash actually changes, fixing `updated_at` previously being stamped to `datetime('now')` on every sync run regardless of whether the deal's data changed (same anti-pattern as migration 024's property_master fix — a batch-sync signature, not a real edit-tracking column) |
| 033 | `033_portfolio_month_snapshot.sql` | New table: `portfolio_month_snapshot` — Portfolio Trends Wave 2 recorded per-property month snapshots (observed values only, never back-cast); additive |
| 034 | `034_edge_pull_log.sql` | New table: `edge_pull_log` — Oxford Edge manual-pull done-state (user state only, holds no market data). Append-only: BEFORE DELETE trigger; BEFORE UPDATE trigger permits only the one-way `voided_at` NULL→timestamp; BEFORE INSERT trigger refuses a reused id (closes `INSERT OR REPLACE`). CHECKs on `pull_kind` enum, `scope_key` length 2–64, `done_on` real ISO date; index `ix_edge_pull_log_kind_scope`. Scope membership is enforced in the route (`server/edge/pull-queue.ts`), not in SQL; additive |
| 038 | `038_census_housing_vacancy_rate.sql` | `market_series`: renames census-acs metric `vacancy_rate` → `housing_vacancy_rate` (ACS B25002/B25004 is RESIDENTIAL vacancy; market-intel displays it, never scores it — 2026-11-27 review). UPDATE only, idempotent; a tuple that already has a `housing_vacancy_rate` row keeps its legacy row (never deleted; ignored by readers) |
| 039 | `039_acq_screen_data_quality.sql` | New `acq_screen_data_quality` (PK `candidate_id`): the latest screen packet's DISPLAY-ONLY completion and data-drag lines (acquisition-underwriting v4.68+) plus `score_input_id`, the input it was scored with. Written only by `scripts/import-acq-screen-packet.ts` in the score's transaction; `/acq/intel` shows it only while the current score uses that input. Never read by scoring, grading or the engine. CHECKs keep each line all-or-nothing. Additive (2026-12-05) |
| 040 | `040_deal_underwriting_baseline.sql` | New `deal_underwriting_baseline`: the frozen at-close underwriting per deal and Variance_Review line (closed-deal variance review, acquisition-underwriting doctrine v4.33). Append-only: BEFORE UPDATE and BEFORE DELETE triggers abort; a correction is a higher `revision` with a reason. Further BEFORE INSERT triggers refuse a colliding insert (closes `INSERT OR REPLACE`/upsert), a revision that is not exactly max+1, and a back-dated `frozen_at`; a CHECK requires a non-blank reason on every revision above 1. Holds its own `close_date` + source (never `property_master.acquisition_date`, which conflicts for five deals). Read by `scripts/variance-extract.ts`; stores no weight, floor or governor constant. Additive (2026-12-17) |
| 041 | `041_recorded_sales.sql` | New `recorded_sales` (PK `transaction_key` = the county-sales monitor's `Comp Key` verbatim; no buyer/seller stored) and `recorded_sales_coverage` (PK `county`; status OK/WARN/ERROR/NO PUBLIC SALE PRICE/SOURCE UNAVAILABLE). Written only by `scripts/import-recorded-sales.ts` (idempotent upsert; a failed or incomplete Notion pull writes nothing; rows missing from a good pull are soft-retired only within a max(5, 50% of live rows) cap; unreadable pages are rejected and counted, not stored). DISPLAY-ONLY: read by `server/ai/comps.ts` to label comps recorded vs web-researched; never read by scoring, grading or capital allocation. Additive |
| 043 | `043_ledger_statement_side.sql` | New nullable `ledger_entries.statement_side`: the side of the statement a row was printed on, stored at ingest, so mapping rulings never infer it from the classification. No backfill. (042 is reserved by an unmerged branch.) |

**Known limits — recorded sales (041), accepted 2026-12-19 after refute round 6 (`wf_95407d5a-9b3`).** None affects price, SF or $/SF, and none reaches scoring or capital allocation; they concern feed-health display only.
- An unreadable coverage page is dropped when the same pull holds no readable page for that county, so a county last stored as OK keeps showing OK until the 14-day STALE rule applies. (The same pages in one pull give WARN.)
- A comps row with a blank Market is stored but never shown on any market, and its county can read "Coverage OK".
- STALE, future-dated coverage and the 18-month window are evaluated at DISPLAY time (`src/lib/recorded-coverage.ts`; the cached `CompSet.recordedCoverage` holds raw status, run date and monitor notes). Row-level evidence eligibility (price, NONARMS-class flags, soft-retirement of a sale after caching) is still decided at fetch time and only changes on the next Refresh; the set-level `sources` count is not re-derived.
- Notion queries carry no explicit sort, so a monitor write during a pull could skip a page; the page is soft-retired within the cap until the next pull.
- A same-day recovery to OK keeps the worse status until the next run date (deliberately conservative); a coverage county missing from `COUNTY_MARKET` with no active sales is invisible on its market.

**NOTE — duplicate migration-number prefix (017):** two files share the `017` numeric prefix — `017_market_series_constraints.sql` and `017_ratify_hurdle_rate.sql` (see rows 017a/017b above). `migrate.ts` sorts filenames by parsed numeric prefix only (`parseInt(a.split('_')[0])`, `migrate.ts:41-45`); files sharing a prefix fall back to `readdirSync` enumeration order for their relative order, which is filesystem-dependent and not a guaranteed alphabetical or creation-order tiebreak. In this case it is harmless — the two `017` files touch disjoint tables (`market_series` vs. `capital_config`) with no dependency between them, so either application order produces the same end state. **Duplicate migration numbers are forbidden going forward** — this note documents the one exception already on disk, not a pattern to repeat. 023 (`023_debt_rate_reset.sql`) and 024 (`024_property_master_content_hash.sql`) are also taken. The next free migration number after this change is **041**.

---

## Tables

### `_migrations` (migration tracking — do NOT modify manually)

```sql
CREATE TABLE IF NOT EXISTS _migrations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  filename    TEXT NOT NULL UNIQUE,
  applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
```

Created automatically by `migrate.ts` on first run. Tracks which `.sql` files have been applied.

---

### `property_master`

```sql
CREATE TABLE IF NOT EXISTS property_master (
  id                TEXT    PRIMARY KEY,
  name              TEXT    NOT NULL,
  market            TEXT,
  address           TEXT,
  property_manager  TEXT,
  pm_contact        TEXT,
  pm_platform       TEXT,
  financial_mode    TEXT    NOT NULL DEFAULT 'pnl',
  rentable_sf       REAL,
  acquisition_date  TEXT,
  ownership_pct     REAL    NOT NULL DEFAULT 1.0,
  ownership_status  TEXT    NOT NULL DEFAULT 'active',
  asset_class       TEXT,
  notes             TEXT,
  created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT    NOT NULL DEFAULT (datetime('now'))
);
```

**Seeded from:** `server/warehouse/property-master.ts` (ratified 14-unit roster, PFI Build Canon).
**`id`:** Stable slug (e.g., `gahanna-industrial`). Never numeric — strings survive reseeds.
**`financial_mode`:** `'pnl'` (P&L statement) or `'cashflow'` (cash flow statement — AppFolio).
**`ownership_pct`:** Oxford's fractional ownership (1.0 = 100%). Applied to NOI for portfolio-level aggregation.
**`basis`** is NOT stored here — it lives on each `import_batch`.

---

### `import_batches`

```sql
CREATE TABLE IF NOT EXISTS import_batches (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  file_name       TEXT    NOT NULL,
  file_hash       TEXT    NOT NULL UNIQUE,
  raw_path        TEXT    NOT NULL,
  file_source     TEXT    NOT NULL DEFAULT 'folder',
  imported_at     TEXT    NOT NULL,
  imported_by     TEXT,
  property_id     TEXT    REFERENCES property_master(id),
  period_start    TEXT,
  period_end      TEXT,
  period_grain    TEXT,
  basis           TEXT    NOT NULL DEFAULT 'unknown',
  source_system   TEXT    NOT NULL DEFAULT 'unknown',
  version         INTEGER NOT NULL,
  status          TEXT    NOT NULL,
  superseded_by   INTEGER REFERENCES import_batches(id),
  confidence      REAL,
  detect_notes    TEXT,
  parser_version  INTEGER NOT NULL DEFAULT 0
);
```

**`basis`:** `'accrual'` | `'cash'` | `'unknown'`. Never aggregate across bases without flagging.
**`status`:** `'committed'` | `'pending-review'` | `'rejected'` | `'superseded'`.
**`source_system`:** `'quickbooks'` | `'yardi'` | `'appfolio'` | `'rent-manager'` | `'unknown'`.
**`file_hash`:** SHA-256 of raw file bytes. Enforces deduplicate-on-hash.
**`superseded_by`:** Points to the newer version of the same file. Older versions stay (audit trail).

---

### `account_mappings`

```sql
CREATE TABLE IF NOT EXISTS account_mappings (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_account_key     TEXT    NOT NULL,
  source_system       TEXT,
  normalized_category TEXT    NOT NULL,
  classification      TEXT    NOT NULL,
  match_kind          TEXT    NOT NULL DEFAULT 'seed',
  property_id         TEXT,
  period              TEXT,    -- added migration 019; NULL = all periods
  note                TEXT,
  created_at          TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mappings_key ON account_mappings(raw_account_key);
```

**`classification`:** `'revenue'` | `'opex'` | `'recovery'` | `'other-income'` | `'below-line'` | `'unknown'`.
**`match_kind`:** `'manual'` (highest precedence) | `'seed'` | `'learned'` (reserved).
**`period`:** Optional year string (e.g. `'2025'`). NULL = unscoped (matches any period). Non-null = matches only the exact period. Used for one-time GL items that must be excluded from a specific year only (e.g. H4: FVC 2025 cell-tower easement sale). `resolveMapping()` applies `AND (period IS NULL OR period = ?)` when the caller passes a period.
**Resolution order:** property-scoped manual > global manual > property-scoped seed > global seed > learned > unmapped. Between manual mappings of the same scope the newest (highest `id`) wins; seed ties keep `id` order. A global manual that names a side never applies to a row on the other side. When a row's side is unknown (`statement_side` is NULL and the row is `excluded`, or it is `'none'` and the account is also seeded on the other side), ingest and `approveImport` hold it, and `addMappingOverride` leaves the row and writes a `side-unclear` issue. Under `'none'`, an account not seeded on the other side takes the newest global manual.
**Side constraint:** An income-side raw account CANNOT be mapped to an opex classification. Enforced in `mapping.ts`.

---

### `ledger_entries`

```sql
CREATE TABLE IF NOT EXISTS ledger_entries (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id           INTEGER NOT NULL REFERENCES import_batches(id),
  property_id         TEXT    NOT NULL,
  period              TEXT    NOT NULL,
  raw_account         TEXT    NOT NULL,
  gl_code             TEXT,
  amount              REAL    NOT NULL,
  normalized_category TEXT    NOT NULL,
  classification      TEXT    NOT NULL,
  mapping_id          INTEGER,
  is_active           INTEGER NOT NULL DEFAULT 1,
  statement_side      TEXT CHECK (statement_side IN ('income', 'expense', 'none'))  -- migration 043
);
CREATE INDEX IF NOT EXISTS idx_ledger_prop_period
  ON ledger_entries(property_id, period, is_active);
```

**`period`:** Year string (e.g., `'2025'`). Grain inferred from filename; annual only for now.
**`statement_side`:** The side of the section the row was printed under, stored at ingest; `'none'` = the section shows neither. NULL = imported before migration 043: re-resolution falls back to the side of `classification`, and saves it here when a mapping rewrites the row. For such a row the saved side can therefore come from an earlier ruling rather than the statement.
**`is_active`:** 0 = superseded (the old version's entries); 1 = current. Always filter `WHERE is_active = 1`.
**`amount`:** Sign-normalized: revenue/recovery/other-income are positive, opex is negative.
**Grain discipline:** Never compare YTD periods to full-year periods. The metrics layer enforces this.

---

### `data_quality_issues`

```sql
CREATE TABLE IF NOT EXISTS data_quality_issues (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id   INTEGER,
  property_id TEXT,
  kind        TEXT    NOT NULL,
  detail      TEXT    NOT NULL,
  severity    TEXT    NOT NULL DEFAULT 'warn',
  status      TEXT    NOT NULL DEFAULT 'open',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);
```

**`kind`:** `'empty-parse'` | `'foot-mismatch'` | `'unmapped-account'` | `'basis-unknown'` | `'cross-basis-comparison'` | `'sign-normalized'` (info) | `'sign-undecidable'` (warn; ingest holds the import in `pending-review` with no flip applied, and `approveImport` refuses while it is open) | `'side-unclear'` (warn; a portfolio-wide mapping was not applied to this import, because its rows do not show whether they are income or expense; closed when a later mapping settles them) | `'restale-skipped'` (warn) | `'stale-version'` (warn; an import whose period already has a committed import that arrived LATER (higher id; `version` is not used because a stale re-derive can move a row between periods) is held in `pending-review` and cannot supersede it; `approveImport` refuses it) | `'property-unresolved'` (error; written by the stale-parser re-derive in `ingest.ts` when the batch's stored property is NULL / blank / `'unknown'`) | `'property-mismatch'` (error; written by the same re-derive when the property detected from the re-dropped filename, which keys the rebuilt ledger rows, differs from the batch's stored property). Both block auto-commit: a `pending-review` batch stays in review (and `approveImport` refuses it with the same reason); a `committed` batch's re-derive is rolled back by `RestaleAbort`, so its rows roll back with it and only a `restale-skipped` note (naming the gate) remains. Audit 2026-11-08, ING-2 ingest path.
**`severity`:** `'error'` (blocks commit) | `'warn'` (logged, non-blocking).
**Gate rule:** Zero `empty-parse` issues + zero `foot-mismatch` issues required by `warehouse:verify`.

---

### `portfolio_month_snapshot`

One row per (property, month); the current month is upserted on each workbook refresh (`frozen = 0`) and frozen once a later month is captured. Lease-derived values; `occ_pct` is the workbook's own occupancy, stored separately (bases never blended). Reconstructed history is never written here.

```sql
CREATE TABLE IF NOT EXISTS portfolio_month_snapshot (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  property_id      TEXT    NOT NULL REFERENCES property_master(id) ON DELETE CASCADE,
  month            TEXT    NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  captured_through TEXT    NOT NULL,                 -- ET calendar day of the last capture into this row
  total_sf         REAL    NOT NULL CHECK (total_sf >= 0),
  leased_sf        REAL    NOT NULL CHECK (leased_sf >= 0),
  in_place_rent    REAL    NOT NULL CHECK (in_place_rent >= 0),   -- monthly $
  lease_count      INTEGER NOT NULL CHECK (lease_count >= 0),
  occ_pct          REAL             CHECK (occ_pct IS NULL OR (occ_pct >= 0 AND occ_pct <= 1)),
  frozen           INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1)),
  recorded_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  UNIQUE (property_id, month)
);

CREATE INDEX IF NOT EXISTS idx_pms_month ON portfolio_month_snapshot(month);
```

---

### `deal_underwriting_baseline`

The "underwritten" half of the closed-deal variance review. One row per (deal, Variance_Review line, revision); the variance review always compares against revision 1 (the at-close figure); later revisions are corrections, disclosed in the row's source note and never substituted. Append-only, enforced by triggers, because a baseline that can be edited later is hindsight. Spec: `docs/superpowers/specs/2026-12-17-closed-deal-variance-loop-design.md`. Written through `server/warehouse/deal-baseline.ts` (`freezeBaseline`, `reviseBaseline`); read by `scripts/variance-extract.ts`.

```sql
CREATE TABLE IF NOT EXISTS deal_underwriting_baseline (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id >= 1),
  deal_key           TEXT    NOT NULL,                 -- stable deal id, e.g. the back-test workbook Deal ID
  property_id        TEXT    REFERENCES property_master(id),  -- NULL for a deal-level figure
  line               TEXT    NOT NULL,                 -- one of the 13 Variance_Review labels (validated in code)
  revision           INTEGER NOT NULL CHECK (revision >= 1),
  underwritten_value REAL    NOT NULL CHECK (underwritten_value BETWEEN -1e308 AND 1e308),
  unit               TEXT    NOT NULL,
  close_date         TEXT    NOT NULL,                 -- YYYY-MM-DD, with its own source
  close_date_source  TEXT    NOT NULL,
  source             TEXT    NOT NULL,                 -- at-close document + locator
  revision_reason    TEXT,                             -- CHECK-enforced non-blank text when revision > 1
  frozen_by          TEXT    NOT NULL,
  frozen_at          TEXT    NOT NULL DEFAULT (datetime('now')) CHECK (frozen_at GLOB 'YYYY-MM-DD HH:MM:SS' shape),
  UNIQUE (deal_key, line, revision),
  CHECK (revision = 1 OR (typeof(revision_reason) = 'text' AND length(trim(revision_reason, ' ' || char(9, 10, 13))) > 0))
);
```

---

## Insurance tables — two different property keys

The two insurance tables do **not** share a property key. Comparing them directly silently matches nothing.

| Table | `property_id` holds | Source |
|---|---|---|
| `property_insurance_policies` (008) | raw **policy-line key**, `ins-<stem>-<line>` (e.g. `ins-9620state350-prop-hfd`). No FK. | policy register import |
| `insurance_loss_events` (022) | `property_master.id` (FK) | broker loss runs |

Rules:
- **Resolve policy keys before any join or comparison.** Any join, filter or set-membership test between a policy row and a property_master id (loss events, snapshot properties, alerts) must first resolve the policy key with `resolveInsuranceProperty(key, masterNames).propertyId` (`server/warehouse/insurance-property-map.ts`). The resolver uses an explicit stem table: add a row there when a new insured location appears.
- **Label-only stems resolve to `propertyId: null`.** A stem with no master row (e.g. `etcpoa`) is label-only. Treat it as covering no property; never fall back to matching the raw key.
- **Current-term collapse groups on the raw key.** It groups on the raw key + `policy_type`, not the resolved id. One property can therefore carry several concurrent policies (9620 Raytown: Westchester + Hartford BOP), and each keeps its own `policyId`.
- **Each loss event attaches to exactly one policy at its property.** The order is: `policy_ref` → the covering term → the most recently incepted policy (`server/warehouse/insurance-loss-analysis.ts`).

Getting this wrong has shipped twice: raw keys in the UI (2026-09-23 review), and loss events that never attached plus an insurance-gap alert on every property (PR #380, 2026-09-24).

---

## Planned Future Tables (do NOT create without architect approval)

| Table | Phase | Purpose |
|-------|-------|---------|
| `period_metrics` | Phase 2 | Persisted computed metrics per property/period |
| `scores` | Phase 2 | Persisted health/attention/capital scores |
| `intel_findings` | Phase 3 | AI-generated property findings |
| `briefings` | Phase 3 | Generated briefing records |

---

## Adding a Migration

1. Create `server/warehouse/migrations/NNN_description.sql` (e.g., `002_add_period_metrics.sql`).
2. Write pure DDL (ALTER TABLE, CREATE TABLE, CREATE INDEX). No DML.
3. Test it: `runMigrations(db)` in a test against an in-memory SQLite.
4. Never modify an existing migration file after it has been applied to production.

---

## Lease Market Intelligence (migration 029)

Spec: `docs/superpowers/specs/2026-09-16-lease-market-intelligence-design.md` (rev 3).

| Table / view | Grain | Notes |
|---|---|---|
| `lm_landing` | intake file / email | immutable; sha256 unique among ok parses; completeness drives removal; `owner_screen_ok` gates the radar |
| `lm_property` | building | identity: `identity_key` = `costar:<id>` when a CoStar id is present else `addr:<market_id>\|<city_norm>\|<address_norm>` (UNIQUE); `address_norm` is NOT unique on its own — the same street address can be 2 properties (two CoStar ids, or the same address in two markets); owner, coordinates, physicals; `ora_property_key` when configured (market-scoped match) |
| `lm_listing` | space | UNIQUE(property_id, suite_norm); two-strike removal; earliest CoStar date on market kept; broker / URL |
| `lm_observation` | space × landing | effective `rent_basis`; `asking_nnn_eq` null when not derivable or out of bounds (`rejected_reason`); quoted opex |
| `lm_listing_event` | change | new / returned / price_cut / price_increase / sf_change / dom_reset / missing / removed |
| `lm_signal` | derived | replaced on each `npm run lease-market:compute` |
| `lm_market_rent_feed` | ORA property | comparable median asking NNN-eq; merged under manual `overlay.marketRents` |
| `lm_radar_decision` | decision | append-only, DB-enforced (`BEFORE UPDATE`/`BEFORE DELETE` triggers `RAISE(ABORT)`); calibration of the radar score |
| `lm_v_current_spaces`, `lm_v_listing_metrics`, `lm_v_radar` | views | read-only agent query surface. `lm_v_listing_metrics.cumulative_reduction_pct` is the compounded `new_value/prev_value` of the recorded `price_cut`/`price_increase` events (migration 032, replacing 029's first-vs-latest `asking_psf_yr` ratio, which folded sf/basis/total changes into a "reduction"); NULL when no `price_cut` was recorded |
