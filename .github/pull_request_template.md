## Summary

<!-- What changed and why. Title format: type(scope): description -->

## Files changed

## Tests / verification

<!-- What covers this change; `npm run gate` result. -->

## Deferred / follow-ups

## Real-data promotion

<!--
REQUIRED when this PR changes a contract, loader, pipeline or config that reads or must match a REAL-DATA
path (scripts/fixtures/real-data-manifest.json: data/**, config/local/**, the property-financials curated
config, goldens, ...). Real data is never tracked, so CI and the gate run on the synthetic stand-in and will
NOT catch a real file the new code rejects. Merging such a PR without promoting the real files breaks the
live Command Center: its release check (ora-live/rebuild-live.ps1) now stops the deploy instead.

Why this section exists: PR #622 moved the Property Financials contract to v07; the rebuilt real
dataset.json sat unpromoted in a worktree's _out/ folder and the live page went dark (2026-12-01).
-->

- [ ] **None** - this PR reads no real-data path differently.
- [ ] **Required before deploy** - list every real file the new code needs, where the rebuilt copy is staged
      (absolute path) and how it was verified against the new contract. Promote it into the canonical checkout
      (archive the old copy first) before shipping to live.

| Real-data path (canonical checkout) | Staged rebuild (absolute path) | Verified how | Promoted? |
|---|---|---|---|
|  |  |  |  |
