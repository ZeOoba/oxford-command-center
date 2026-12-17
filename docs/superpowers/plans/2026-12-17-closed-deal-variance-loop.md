# Closed-deal variance loop — implementation plan

Spec: `docs/superpowers/specs/2026-12-17-closed-deal-variance-loop-design.md` · Lane L3 · Worktree `backtest-variance-loop`

## Capability audit (code, 2026-12-17)

| Component | Owner / status |
|---|---|
| NOI per property-period | EXISTS `server/warehouse/metrics.ts` `propertyPeriodMetrics` (reuse; do not re-derive) |
| Date add with month-end clamp | ABSENT as ISO-date. `addMonths` in `src/analytics/portfolio-trends.ts` is month-key only |
| Review marks 12/24/36, period selection | ABSENT (grep: no `reviewMark` / variance-review code in server, src, scripts, tests) |
| Capex split by system | ABSENT (grep `roof\|paving\|hvac` over `server/warehouse`: only unrelated hits) |
| Tax / insurance actuals | `tax-analysis.ts`, `insurance-history.ts` are advisory builders, not readers → tax is a direct read of `property_tax_assessments`; insurance is always DATA-GAP by the 2026-12-18 ruling (the register is read only for an in-year row count) |
| At-close baseline | BUILT this branch: migration 040, `deal-baseline.ts`, `src/contracts/deal-baseline.ts` |
| Delta, delta %, ROUTE | EXISTS in the back-test workbook formulas — never re-implemented here |

## Tasks (TDD: test first, watch it fail, then implement)

1. **Baseline** — `tests/unit/deal-baseline.test.ts` · `040_deal_underwriting_baseline.sql` · `src/contracts/deal-baseline.ts` · `server/warehouse/deal-baseline.ts`
2. **Periods** — `tests/unit/variance-periods.test.ts` · `server/warehouse/variance-periods.ts` (`addMonths`, `reviewMarks`, `selectActualPeriod`)
3. **Actuals** — `tests/unit/variance-actuals.test.ts` · `server/warehouse/variance-actuals.ts` (NOI and tax; insurance, capex-by-system and Tier-2 always DATA-GAP by ruling)
4. **Extractor CLI** — `tests/unit/variance-extract.test.ts` · `scripts/variance-extract.ts` (read-only handle, workbook column order, DATA-GAP summary)
5. **Wrap** — `architecture/database-schema.md` entry · `npm run gate` · refute-financial-change (needs Gabriel's opt-in) · PR

## Done bar

Tests green and watched red first; typecheck and lint clean; gate green; `check:refute` trailer from a real workflow run; extractor output verified against the live warehouse read-only on one deal; no write to the live DB or the workbook.
