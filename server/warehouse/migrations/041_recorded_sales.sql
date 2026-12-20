-- 041_recorded_sales.sql
-- Recorded county industrial sales (<150K SF) mirrored READ-ONLY from the ora-county-sales-monitor's two
-- Notion databases (Comps -> recorded_sales, Coverage -> recorded_sales_coverage) by
-- scripts/import-recorded-sales.ts. Display-only: no engine, score, grader or capital-allocation path
-- reads these tables. server/ai/comps.ts surfaces them as "recorded" comps beside the web-researched ones.
--
-- recorded_sales.transaction_key is the monitor's own natural key (`County|Parcel|SaleDate|Price`), taken
-- verbatim from the Notion "Comp Key" column and never re-derived here (the monitor's rule: its key format
-- and county labels never change). Re-imports UPSERT by it, so flags and SF that the monitor later refines
-- update in place; a row the monitor retires is soft-retired (active = 0), never deleted.
-- Buyer and seller names are deliberately NOT stored: the comps surface does not need them.
--
-- recorded_sales_coverage keeps the LATEST coverage row per county (one row each), so a degraded county
-- (WARN / ERROR) or a stale feed surfaces as a WARN instead of silence.
-- Architect-owned migration; additive only (two new tables, no change to an existing one).
CREATE TABLE IF NOT EXISTS recorded_sales (
  transaction_key  TEXT    PRIMARY KEY,
  county           TEXT    NOT NULL CHECK (county <> ''),
  state            TEXT,
  market           TEXT,
  parcel_id        TEXT,
  address          TEXT    NOT NULL,
  sale_date        TEXT    NOT NULL,                       -- strict ISO YYYY-MM-DD
  sale_price       REAL    CHECK (sale_price IS NULL OR sale_price > 0),
  building_sf      REAL    CHECK (building_sf IS NULL OR building_sf > 0),
  price_psf        REAL    CHECK (price_psf IS NULL OR price_psf > 0),
  sf_source        TEXT,
  flags            TEXT    NOT NULL DEFAULT '',            -- monitor flags, comma-joined, sorted
  parcel_count     INTEGER,
  source           TEXT,
  first_seen       TEXT,
  last_synced      TEXT,
  active           INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  retired_at       TEXT,
  imported_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_recorded_sales_market_date ON recorded_sales (market, sale_date);
CREATE INDEX IF NOT EXISTS idx_recorded_sales_county_date ON recorded_sales (county, sale_date);

CREATE TABLE IF NOT EXISTS recorded_sales_coverage (
  county             TEXT    PRIMARY KEY CHECK (county <> ''),
  state              TEXT,
  market             TEXT,
  status             TEXT    NOT NULL CHECK (status IN ('OK', 'WARN', 'ERROR', 'NO PUBLIC SALE PRICE', 'SOURCE UNAVAILABLE')),
  run_date           TEXT    NOT NULL,                     -- the monitor's run date for this row
  window_start       TEXT,
  raw_rows           INTEGER,
  transactions       INTEGER,
  clean_psf_rows     INTEGER,
  nonarms_rows       INTEGER,
  median_psf         REAL,
  newest_sale_date   TEXT,
  newest_entry_date  TEXT,
  notes              TEXT,
  imported_at        TEXT    NOT NULL DEFAULT (datetime('now'))
);
