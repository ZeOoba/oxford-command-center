-- 039_acq_screen_data_quality.sql
-- Display-only STAGE 3.5 lines from screen packets (acquisition-underwriting v4.68+): how much of a screen
-- rests on confirmed data (notes.completion) and how many points the unverified inputs cost
-- (notes.dataDrag). Parsed by server/warehouse/acq-screen-notes.ts.
--
-- One row per candidate = the latest screen imported for it. Kept OUT of acq_candidates /
-- acq_score_inputs / acq_scores so no engine, scoring, grading or calibration path can read it and
-- inputs_version is untouched. Written only by scripts/import-acq-screen-packet.ts, inside the same
-- BEGIN IMMEDIATE as the score it accompanies. A newer screen with no lines (pre-v4.68, or a malformed
-- line) overwrites with NULLs. score_input_id is the input the packet was scored with: /acq/intel shows
-- the figures only while the candidate's CURRENT score was made from that same input (same input_json),
-- so a later score of a different input on another path (POST /acq/score, the Grader) hides them, while
-- a regime re-score of the unchanged input keeps them (adversarial review 2026-12-05).
-- Approved by Gabriel (architect) in-turn 2026-12-05, score_input_id included. Additive only.
CREATE TABLE IF NOT EXISTS acq_screen_data_quality (
  candidate_id        TEXT    PRIMARY KEY REFERENCES acq_candidates(id),
  score_input_id      INTEGER REFERENCES acq_score_inputs(id),
  screened_at         TEXT    NOT NULL,              -- packet screenedAt (YYYY-MM-DD)
  skill_version       TEXT    NOT NULL,
  inputs_confirmed    INTEGER CHECK (inputs_confirmed  >= 0),
  inputs_calculated   INTEGER CHECK (inputs_calculated >= 0),
  inputs_estimated    INTEGER CHECK (inputs_estimated  >= 0),
  inputs_unknown      INTEGER CHECK (inputs_unknown    >= 0),
  pct_confirmed       INTEGER CHECK (pct_confirmed BETWEEN 0 AND 100),
  combined_as_scored  REAL,
  combined_mid_range  REAL,
  data_drag_pts       REAL,
  updated_at          TEXT    NOT NULL DEFAULT (datetime('now')),
  -- each line is all-or-nothing
  CHECK ((inputs_confirmed IS NULL) = (inputs_calculated IS NULL)
     AND (inputs_confirmed IS NULL) = (inputs_estimated IS NULL)
     AND (inputs_confirmed IS NULL) = (inputs_unknown IS NULL)
     AND (inputs_confirmed IS NULL) = (pct_confirmed IS NULL)),
  CHECK ((combined_as_scored IS NULL) = (combined_mid_range IS NULL)
     AND (combined_as_scored IS NULL) = (data_drag_pts IS NULL))
);
