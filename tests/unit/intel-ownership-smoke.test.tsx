// tests/unit/intel-ownership-smoke.test.tsx
//
// Render-level SMOKE test for the Ownership Intelligence view (PFI Phase B.3). The heavy intel
// views are normally browser-verified (the pure logic carries the coverage), but the sandbox
// brain server 500s on every /api route, so a crash-smoke that actually mounts the view closes
// the integration gap: it proves the morning-briefing hero, heat-strip, and since-acquisition
// leaderboard render without throwing on real-shaped data (incl. the null-$/SF property).
//
// We seed a local TanStack QueryClient cache with the ANALYTICS_KEYS so the hooks resolve from
// cache with NO network and NO module mocking — `vitest.config.ts` sets `isolate: false`, under
// which `vi.mock` can bleed across the suite, so cache-seeding is the safe pattern. OwnershipView
// uses only jsdom-friendly primitives (no @visx charts), so it mounts cleanly.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { OwnershipView } from '../../src/modules/intel/OwnershipView';
import { PropertyIntelView } from '../../src/modules/intel/PropertyIntelView';
import {
  ANALYTICS_KEYS,
  type PropertyScore,
  type PeriodMetrics,
  type SinceAcquisition,
} from '../../src/modules/intel/analytics-hooks';

const score = (over: Partial<PropertyScore>): PropertyScore => ({
  propertyId: 'p',
  propertyName: 'P',
  period: '2025',
  health: 70,
  healthBand: 'good',
  attentionBand: 'green',
  capitalAction: 'hold',
  subScores: {},
  noiPerSfQuartile: 2,
  benchmarkCohortSize: 1,
  reasons: [],
  ...over,
});

const pm = (over: Partial<PeriodMetrics>): PeriodMetrics => ({
  propertyId: 'p',
  propertyName: 'P',
  period: '2025',
  grainHint: 'year',
  basis: 'cash',
  rentableSf: 10000,
  ownershipPct: 1,
  revenue: 100,
  opex: 40,
  noi: 60,
  noiMargin: 0.6,
  expenseRatio: 0.4,
  capex: 0,
  ti: 0,
  leasing: 0,
  categories: {},
  revenueCategories: {},
  revenuePerSf: 0.01,
  noiPerSf: 0.006,
  expensePerSf: 0.004,
  taxesPerSf: 0.001,
  insurancePerSf: 0.0005,
  repairsPerSf: 0.0008,
  oxfordNoi: 60,
  ...over,
});

const sa = (over: Partial<SinceAcquisition>): SinceAcquisition => ({
  propertyId: 'p',
  anchorPeriod: '2023',
  latestPeriod: '2025',
  comparable: true,
  revenueGrowth: null,
  noiGrowth: null,
  noiPerSfGrowth: null,
  taxesGrowth: null,
  insuranceGrowth: null,
  revenuePerSfGrowth: null,
  noiCagr: null,
  ...over,
});

function seededClient(): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  const scores: PropertyScore[] = [
    score({ propertyId: 'red-branch', propertyName: '9050 Red Branch', attentionBand: 'green', healthBand: 'good', capitalAction: 'hold', noiPerSfQuartile: 1 }),
    score({ propertyId: 'club-solar', propertyName: '1851 Solar', attentionBand: 'red', healthBand: 'concern', capitalAction: 'disposition-candidate', noiPerSfQuartile: 4, reasons: ['bottom-quartile NOI/SF'] }),
  ];
  const metrics: PeriodMetrics[] = [
    pm({ propertyId: 'red-branch', propertyName: '9050 Red Branch', noi: 1_100_224, oxfordNoi: 1_100_224, noiPerSf: 6.25 }),
    pm({ propertyId: 'club-solar', propertyName: '1851 Solar', noi: 507_472, oxfordNoi: 507_472, rentableSf: null, noiPerSf: null }), // null-$/SF property
  ];
  const sinceAcquisition: SinceAcquisition[] = [
    sa({ propertyId: 'red-branch', noiGrowth: 0.12, noiPerSfGrowth: 0.1, comparable: true }),
    sa({ propertyId: 'club-solar', comparable: false }), // excluded → "insufficient history" note
  ];
  qc.setQueryData(ANALYTICS_KEYS.scores, scores);
  qc.setQueryData(ANALYTICS_KEYS.metrics, metrics);
  qc.setQueryData(ANALYTICS_KEYS.growth, { growth: [], sinceAcquisition });
  qc.setQueryData(ANALYTICS_KEYS.anomalies, []);
  qc.setQueryData(ANALYTICS_KEYS.pm, []);
  return qc;
}

afterEach(() => cleanup());

describe('OwnershipView (render smoke)', () => {
  it('mounts the briefing hero, heat-strip and leaderboard on real-shaped data without crashing', () => {
    render(
      <QueryClientProvider client={seededClient()}>
        <OwnershipView onOpenProperty={() => {}} period={null} periodLabel={null} />
      </QueryClientProvider>,
    );
    // getByText throws if the node is absent, so each call is itself the presence assertion
    // (toBeTruthy avoids depending on jest-dom matcher types, which this repo doesn't wire into tsc).
    // Hero verdict sentence (portfolioVerdict) rendered.
    expect(screen.getByText(/portfolio NOI across 2 properties/i)).toBeTruthy();
    // "disposition candidate" appears in both the verdict and the capital labels — assert ≥1.
    expect(screen.getAllByText(/disposition candidate/i).length).toBeGreaterThan(0);
    // Section headers present (hero + below-the-fold leaderboard).
    expect(screen.getByText('Morning Briefing')).toBeTruthy();
    expect(screen.getByText('Compounding Since Acquisition')).toBeTruthy();
    // A property name renders (heat tile / matrix), and the null-$/SF property did not crash.
    expect(screen.getAllByText('1851 Solar').length).toBeGreaterThan(0);
    // The since-acq leaderboard excluded the incomparable property with a note.
    expect(screen.getByText(/excluded — insufficient history/i)).toBeTruthy();
  });
});

// Design review 2026-10-31 finding 8: ledger NOI names its basis so it is never read against the
// Overview's workbook NOI; a YTD level says it is a partial year.
describe('OwnershipView — NOI basis labels', () => {
  it('labels both band NOI tiles as ledger, entity 100% for the portfolio level', () => {
    const { container } = render(
      <QueryClientProvider client={seededClient()}>
        <OwnershipView onOpenProperty={() => {}} period={null} periodLabel={null} />
      </QueryClientProvider>,
    );
    expect(container.querySelectorAll('[data-basis="ledger"]').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('latest full year · entity 100%')).toBeTruthy();
    expect(screen.getByText('ownership-weighted')).toBeTruthy();
  });

  it('marks a YTD level as partial (the flag IntelModule derives with isYtdPeriod)', () => {
    render(
      <QueryClientProvider client={seededClient()}>
        <OwnershipView onOpenProperty={() => {}} period="2026" periodLabel="2026 YTD" periodIsYtd />
      </QueryClientProvider>,
    );
    expect(screen.getByText('2026 YTD · partial · entity 100%')).toBeTruthy();
  });

  it('adds no partial cue to a full-year level', () => {
    render(
      <QueryClientProvider client={seededClient()}>
        <OwnershipView onOpenProperty={() => {}} period="2025" periodLabel="FY2025" />
      </QueryClientProvider>,
    );
    expect(screen.getByText('FY2025 · entity 100%')).toBeTruthy();
  });
});

describe('PropertyIntelView — NOI basis label', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    // The view's charts measure their container (src/lib/useMeasure.ts); jsdom has no ResizeObserver.
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('labels the property NOI tile as ledger', () => {
    render(
      <QueryClientProvider client={seededClient()}>
        <PropertyIntelView propertyId="red-branch" onSelectProperty={() => {}} period={null} periodLabel={null} />
      </QueryClientProvider>,
    );
    const tile = screen.getByText(/^NOI \(latest FY\)$/).closest('div.min-w-0');
    expect(tile).not.toBeNull();
    expect(tile!.querySelector('[data-basis="ledger"]')).not.toBeNull();
  });

  // The module label describes the whole portfolio's year; this tile shows one property's figure.
  it.each([
    ['red-branch', 'NOI (FY2026)'],
    ['club-solar', 'NOI (2026 YTD)'],
    ['no-2026', 'NOI (FY2025)'], // no 2026 row: the tile falls back to its latest full year and says so
  ])('labels the NOI tile with the length of the figure shown: %s', (id, label) => {
    const qc = seededClient();
    qc.setQueryData(ANALYTICS_KEYS.scores, [score({ propertyId: id, propertyName: id })]);
    qc.setQueryData(ANALYTICS_KEYS.metrics, [
      pm({ propertyId: id, period: '2025' }),
      pm({ propertyId: 'red-branch', period: '2026' }),
      pm({ propertyId: 'club-solar', period: '2026', grainHint: 'ytd' }),
    ]);
    render(
      <QueryClientProvider client={qc}>
        <PropertyIntelView propertyId={id} onSelectProperty={() => {}} period="2026" periodLabel="2026 (FY + YTD)" />
      </QueryClientProvider>,
    );
    expect(screen.getByText(/^NOI \(/).textContent).toBe(label);
  });
});

// Gabriel 2026-12-15: warn where escrow left out of NOI overstates it; the figure itself is unchanged.
describe('escrow warning on NOI tiles', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const withGap = () => {
    const qc = seededClient();
    qc.setQueryData(ANALYTICS_KEYS.metrics, [
      pm({ propertyId: 'red-branch', propertyName: '9050 Red Branch', ownershipPct: 0.5, escrowNotInNoi: 200_000 }),
      pm({ propertyId: 'red-branch', propertyName: '9050 Red Branch', ownershipPct: 0.5, period: '2026', grainHint: 'ytd', escrowNotInNoi: 100_000 }),
      pm({ propertyId: 'club-solar', propertyName: '1851 Solar' }),
    ]);
    return qc;
  };
  const chips = () => screen.queryAllByText(/too high: escrow not counted$/).map((e) => e.textContent);
  const ownership = (qc: QueryClient, period: string | null) =>
    render(<QueryClientProvider client={qc}><OwnershipView onOpenProperty={() => {}} period={period} periodLabel={period} /></QueryClientProvider>);

  it('shows the 100% and Oxford-share gaps of the selected period on the portfolio tiles', () => {
    ownership(withGap(), null);
    expect(chips()).toEqual(['~$200K too high: escrow not counted', '~$100K too high: escrow not counted']);
    cleanup();
    ownership(withGap(), '2026');
    expect(chips()).toEqual(['~$100K too high: escrow not counted', '~$50K too high: escrow not counted']);
  });

  it('shows nothing when no property has a gap', () => {
    ownership(seededClient(), null);
    expect(chips()).toEqual([]);
  });

  it('warns on the property NOI tile only for the affected property', () => {
    const view = (id: string) => render(<QueryClientProvider client={withGap()}><PropertyIntelView propertyId={id} onSelectProperty={() => {}} period={null} periodLabel={null} /></QueryClientProvider>);
    view('red-branch');
    expect(chips()).toEqual(['~$200K too high: escrow not counted']);
    cleanup();
    view('club-solar');
    expect(chips()).toEqual([]);
  });
});
