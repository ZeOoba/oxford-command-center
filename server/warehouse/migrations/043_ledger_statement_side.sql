-- 043_ledger_statement_side.sql
-- Which side of the statement a ledger row was printed on, taken from its section header at ingest:
-- 'income', 'expense', or 'none' (a section that shows neither, e.g. OTHER ITEMS). A classification cannot
-- stand in for it: 'excluded' names no side, and an unmapped or two-sided account is only a guess.
-- NULL = imported before this migration; readers fall back to the side of the row's classification
-- (rowSideHint in server/warehouse/mapping.ts), and that side is saved here the first time a mapping rewrites the
-- row (sideToKeep). Additive only, no backfill.
-- Approved by Gabriel (architect) in-turn 2026-12-24.
ALTER TABLE ledger_entries ADD COLUMN statement_side TEXT CHECK (statement_side IN ('income', 'expense', 'none'));
