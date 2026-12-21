-- 040_deal_underwriting_baseline.sql
-- At-close underwriting baseline: the "underwritten" half of the closed-deal variance review
-- (acquisition-underwriting doctrine v4.33; spec docs/superpowers/specs/2026-12-17-closed-deal-variance-loop-design.md).
-- Additive only. No existing table is altered. No governor or scoring constant is stored here.
--
-- Why append-only: the doctrine compares what was underwritten AT CLOSE with what happened. A
-- baseline that can be edited later is hindsight. A correction is a NEW higher revision with a
-- reason; the earlier row stays. Triggers make UPDATE and DELETE abort so no code path can bypass
-- this, in the style of 034_edge_pull_log.sql. SQLite cannot make a table undroppable: DROP TABLE or DROP
-- TRIGGER on a writable handle still works, so this guards every INSERT/UPDATE/DELETE path, not the schema.
--
-- close_date is stored here with its own source rather than read from property_master.acquisition_date,
-- because the back-test reconciliation found five deals whose sources disagree on the close date.
-- NEVER modify this file after it has been applied to production.

CREATE TABLE IF NOT EXISTS deal_underwriting_baseline (
  -- id >= 1: inside a BEFORE INSERT trigger an auto-assigned NEW.id reads as -1, so a stored row with id -1
  -- would match every later insert in trg_deal_baseline_no_replace and wedge the table for good.
  id                 INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id >= 1),
  deal_key           TEXT    NOT NULL,                 -- stable deal id, e.g. the BackTestDataset Deal ID
  property_id        TEXT    REFERENCES property_master(id),  -- NULL for a deal-level (multi-building) figure
  line               TEXT    NOT NULL,                 -- one of the 13 Variance_Review line labels (validated in code)
  revision           INTEGER NOT NULL CHECK (revision >= 1),
  -- Finite only: SQLite stores an overflowing literal such as 9e999 as +Inf.
  underwritten_value REAL    NOT NULL CHECK (underwritten_value BETWEEN -1e308 AND 1e308),
  unit               TEXT    NOT NULL,                 -- Variance_Review column G: '$/yr', '%', 'months', ...
  close_date         TEXT    NOT NULL,                 -- YYYY-MM-DD
  close_date_source  TEXT    NOT NULL,
  source             TEXT    NOT NULL,                 -- at-close document + locator
  revision_reason    TEXT,                             -- CHECK-enforced non-blank text when revision > 1
  frozen_by          TEXT    NOT NULL,
  frozen_at          TEXT    NOT NULL DEFAULT (datetime('now')) CHECK (frozen_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]'),
  UNIQUE (deal_key, line, revision),
  -- A revision without a recorded reason is indistinguishable from a silent edit.
  CHECK (revision = 1 OR (typeof(revision_reason) = 'text' AND length(trim(revision_reason, ' ' || char(9, 10, 13))) > 0))
);

CREATE INDEX IF NOT EXISTS idx_deal_baseline_deal ON deal_underwriting_baseline(deal_key, line, revision);

CREATE TRIGGER IF NOT EXISTS trg_deal_baseline_no_update
BEFORE UPDATE ON deal_underwriting_baseline
BEGIN
  SELECT RAISE(ABORT, 'deal_underwriting_baseline is append-only: insert a new revision instead');
END;

CREATE TRIGGER IF NOT EXISTS trg_deal_baseline_no_delete
BEFORE DELETE ON deal_underwriting_baseline
BEGIN
  SELECT RAISE(ABORT, 'deal_underwriting_baseline is append-only: rows are never deleted');
END;

-- INSERT OR REPLACE deletes the conflicting row without firing the DELETE trigger (SQLite's recursive
-- triggers are off by default), so a REPLACE could overwrite revision 1 in place. Refuse any insert
-- that collides with an existing (deal, line, revision) or id before the REPLACE path can run.
CREATE TRIGGER IF NOT EXISTS trg_deal_baseline_no_replace
BEFORE INSERT ON deal_underwriting_baseline
WHEN EXISTS (
  SELECT 1 FROM deal_underwriting_baseline
  WHERE (deal_key = NEW.deal_key AND line = NEW.line AND revision = NEW.revision)
     OR (NEW.id >= 1 AND id = NEW.id)
)
BEGIN
  SELECT RAISE(ABORT, 'deal_underwriting_baseline is append-only: that revision already exists');
END;

-- Revisions are numbered 1, 2, 3 ... per (deal, line) with no gaps, and frozen_at cannot be dated before
-- today (UTC, the same clock as the default): a back-dated row would defeat the "frozen after close" disclosure.
CREATE TRIGGER IF NOT EXISTS trg_deal_baseline_sequence
BEFORE INSERT ON deal_underwriting_baseline
WHEN NEW.revision <> COALESCE((SELECT MAX(revision) FROM deal_underwriting_baseline WHERE deal_key = NEW.deal_key AND line = NEW.line), 0) + 1
BEGIN
  SELECT RAISE(ABORT, 'deal_underwriting_baseline is append-only: revisions must be numbered 1, 2, 3 with no gaps');
END;

CREATE TRIGGER IF NOT EXISTS trg_deal_baseline_no_backdate
BEFORE INSERT ON deal_underwriting_baseline
WHEN NEW.frozen_at < date('now')
BEGIN
  SELECT RAISE(ABORT, 'deal_underwriting_baseline is append-only: frozen_at cannot be back-dated');
END;
