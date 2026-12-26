import type { PortfolioSnapshot, ScenarioName } from '../../src/contracts/index';
import { mentionsAnyTerm } from '../briefing/confidential-normalize';
import { dealListIncomplete, textForms } from './deal-name-gate';
import { knownTowns, labelKey, shortDealNames, streetMatcher, titleNames, titleTowns, touchesName, usesName } from './confidential-street';
import {
  buildAnalytics,
  portfolioKpis,
  marketAllocation,
  revenueAtRisk,
  debtSummary,
} from '../../src/analytics/engine';
import { evaluateConditions } from '../../src/analytics/conditions';
import type { InsightCategory } from '../../src/analytics/types';
import { isInvestmentProperty, landlordCostsNotSourced } from '../../src/analytics/property-basis';
import { BLANK_IN_WORKBOOK, blankGovernorInputs } from '../../src/analytics/governor-inputs';
import { isAffiliateNoteProperty, propertyLtvLabel } from '../../src/analytics/debt-basis';
import { TOTAL_DEBT_BASIS, EXTERNAL_DEBT_BASIS, affiliateIncompleteNames, affiliateNotesAmountText, debtBasisIssues, ltvIncompleteNames, noiIncompleteNames, portfolioNoiText } from './debt-basis-copy';
import { fmtUsdCompact, fmtPct } from '../../src/analytics/format';
import { contractAnnualRent } from '../../src/analytics/lease-rent';
import { loanStatusLabel } from '../../src/analytics/loan-status';
import { isLabelOnlyPolicy, OWNED_OFF_WORKBOOK, resolveInsuranceProperty } from '../warehouse/insurance-property-map';
import { referenceDate } from '../config';

/**
 * The agent's tools over the company spine. Each runs against the in-memory
 * PortfolioSnapshot (live on the server, baked on the mirror) and returns a SMALL,
 * structured result — never a whole-JSON dump. Results carry `refs` so the model can
 * cite specific entities as `[[type:id|label]]`, which the UI renders as clickable
 * chips that deep-link to the entity drawer.
 */

export interface EntityRefLite {
  type: 'property' | 'lease' | 'loan' | 'deal' | 'insurance' | 'cashEntity' | 'counterparty';
  id: string;
  label: string;
}
export interface ToolResult {
  data: unknown;
  refs: EntityRefLite[];
}

/** What a warehouse tool sees: the snapshot already tightened by the live roster, and the roster text scan. */
export interface WarehouseToolContext {
  snapshot: PortfolioSnapshot;
  confidentialScan?: (value: unknown) => { dealLabel: string } | null;
}
/** Server-only tools over the SQLite warehouse (server/ai/warehouse-tools.ts), injected into runAgent.
 *  Only the TYPE lives here: this module also runs on the Cloudflare mirror, which has no warehouse.
 *  `run` is synchronous on purpose (no await between the roster check and the next request). */
export interface WarehouseToolset {
  defs: ReadonlyArray<{ name: string; description: string; input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[] } }>;
  labels: Readonly<Record<string, string>>;
  run: (name: string, input: Record<string, unknown>, ctx: WarehouseToolContext) => ToolResult;
}
type Exec = (snapshot: PortfolioSnapshot, input: Record<string, unknown>) => ToolResult;

/**
 * Hard Invariant 3 on the AI egress (OI-225). `get_deals` and `search_entities` already dropped
 * `confidential:true` rows; `get_alerts` and `get_relationships` did not, and every tool result is
 * appended verbatim into the outbound Anthropic `messages` array.
 *
 * Keyed on the `confidential` FLAG, not on the confidential-terms roster: this must work on the
 * Cloudflare mirror, which is deliberately baked WITH confidential data under
 * MIRROR_INCLUDE_CONFIDENTIAL=1 and has no filesystem to read a roster from. The terms-based scan is
 * a second, server-only layer injected into runAgent.
 *
 * The filter lives HERE and not in src/analytics/conditions.ts on purpose: the dashboard and the
 * briefing legitimately show Gabriel his own confidential alerts. It is only the egress that must
 * not carry them.
 *
 * `mentions` is the free-text residue sweep — dropping rows by id alone is not enough, because a
 * human can name a confidential deal from a PUBLIC row's free text (a next-action cross-reference,
 * say). scripts/bake-mirror.ts's redactConfidential hit the identical case; that was a high-severity
 * refute finding there, so it is built in here rather than waiting to be rediscovered.
 */
export function confidentialScope(s: PortfolioSnapshot): {
  ids: Set<string>;
  any: boolean;
  /** Hides a row or detail: the title, shortName, everyday name, or a name shortened from the title. */
  mentions: (text: string | null | undefined) => boolean;
  /** `mentions`, or its street address. For contact records. Not for engine sentences or owned names, whose
   *  own numbers and streets can match by chance. */
  noteMentions: (text: string | null | undefined) => boolean;
  /** A name shortened from the title, for an email address ("leasing@kestrel.test"). Never a deal's own town. */
  shortNamed: (text: string | null | undefined) => boolean;
  /** The full title, the name people use for it, or its street address. For questions, document passages and
   *  contact emails and markets; reads links and run-together file names. Not checked: a name shortened from the
   *  title (Gabriel, 2026-12-24: it hides rows, never refuses a question), a `shortName` (ruling 2026-10-15,
   *  deal-name-gate.ts), and a name or address an owned property or public deal also carries. */
  namedIn: (text: string | null | undefined) => boolean;
  /** namedIn for a question or the history, which are ordinary sentences: "our 5 main tenants" is not 5 Main St. */
  askedAbout: (text: string | null | undefined) => boolean;
} {
  const confidential = s.deals.filter((d) => d.confidential);
  const ids = new Set(confidential.map((d) => d.id));
  const names = confidential
    .flatMap((d) => [d.name, d.shortName])
    .filter((n): n is string => !!n);
  // What people type: Notion titles end "— City, ST", and nobody writes that part in a note.
  const none = new Set<string>();
  const forTitles = confidential.length > 0 ? titleTowns(s) : none;
  const typed = confidential.flatMap((d) => titleNames(d.name, forTitles, d.location));
  // Shortened further ("Kestrel" for "Kestrel Center"): hides rows and details, never refuses a question (Gabriel, 2026-12-24).
  const towns = confidential.length > 0 ? knownTowns(s) : none;
  const short = [...new Set(confidential.flatMap((d) => shortDealNames(d, towns)))];
  const hiding = [...new Set([...typed, ...short])];
  const street = streetMatcher(s);
  const mentions = (text: string | null | undefined): boolean => mentionsAnyTerm(text, names) || touchesName(text, hiding);
  const publicNames = confidential.length > 0 ? [...(s.properties ?? []), ...s.deals.filter((d) => !d.confidential)].map((x) => x.name) : [];
  const publicAddresses = [...publicNames, ...s.deals.flatMap((d) => (!d.confidential && d.location ? [d.location] : []))];
  const unshared = typed.filter((n) => !publicNames.some((x) => usesName(x, [n])));
  const titles = confidential.map((d) => d.name).filter((n) => n !== '');
  const named = (text: string | null | undefined, question: boolean): boolean => confidential.length > 0 && !!text &&
    textForms(text).some((x) => mentionsAnyTerm(x, titles) || usesName(x, unshared) || street.spoken(x, publicAddresses, question));
  return {
    ids,
    any: confidential.length > 0,
    mentions,
    shortNamed: (text) => touchesName(text, short),
    noteMentions: (text) => mentions(text) || street.prose(text ?? null),
    namedIn: (text) => named(text, false),
    askedAbout: (text) => named(text, true),
  };
}

/** Stand-in for a deal's typed next action. Notes are never sent (Gabriel, 2026-12-24): people write a deal's
 *  shorthand in them ("hold until Sample closes") and no matcher catches every one. */
const NOTE_ON_FILE = 'On file. Typed notes are not sent to the assistant; the Deals screen shows this one.';
const withoutNotes = (s: PortfolioSnapshot): PortfolioSnapshot =>
  ({ ...s, deals: s.deals.map((d) => (d.nextAction ? { ...d, nextAction: NOTE_ON_FILE } : d)) });

/** The same text on every call: a notice only when a policy is left out would disclose that one was. */
const INSURANCE_ALERT_COVERAGE = 'Insurance alerts cover only policies matched to an owned property. Any owned property may have a further policy that is not matched here, and one under noMatchedPolicyFor may still have a lapsed policy; the Insurance screen has them all.';
/** "29000 Information Lane, Easton MD 21601 (Bldg + land)" is the property's own name with a ZIP and a note after it.
 *  Only the policy cell is shortened: "(Bldg B)" is not the owned "(Bldg A)". */
const bareLabel = (x: string): string => labelKey(x.replace(/\s*\([^()]*\)\s*$/, '').replace(/,?\s+\d{5}(?:-\d{4})?\s*$/, ''));
/** Only policies matched to an owned property, under that property's own name (Gabriel, 2026-12-24): the workbook's
 *  Property cell is typed and can name a deal. Typed coverage and carrier are dropped when they point at a deal, or
 *  when the deal list is incomplete and nothing could be checked. */
function withOwnedInsurance(s: PortfolioSnapshot, conf: ReturnType<typeof confidentialScope>): { snapshot: PortfolioSnapshot; noMatchedPolicyFor: string[] } {
  const names = new Map([...s.properties.map((p): [string, string] => [p.id, p.name]), ...OWNED_OFF_WORKBOOK]);
  const matched = new Set<string>();
  const idOf = (p: PortfolioSnapshot['insurance'][number]): string | null => {
    const id = resolveInsuranceProperty(p.id, names).propertyId;
    if (id !== null) return id;
    if (isLabelOnlyPolicy(p.id)) return null;
    const same = (key: string): string[] => [...names].filter(([, name]) => labelKey(name) === key).map(([k]) => k);
    const exact = same(labelKey(p.property));
    const near = exact.length > 0 ? exact : same(bareLabel(p.property));
    return near.length === 1 ? near[0]! : null;
  };
  const down = dealListIncomplete(s);
  const clean = (t: string | null): string | null => (down || conf.noteMentions(t) ? null : t);
  const insurance = s.insurance.flatMap((p) => {
    const id = idOf(p);
    if (id === null) return [];
    matched.add(id);
    return [{ ...p, property: names.get(id)!, coverage: clean(p.coverage), carrier: clean(p.carrier) }];
  });
  return { snapshot: { ...s, insurance }, noMatchedPolicyFor: [...names].filter(([id]) => !matched.has(id)).map(([, name]) => name) };
}

/** Contacts and documents can name a deal that a partial list does not have, so nothing could be checked. */
export const PIPELINE_DOWN = 'Not available while the deal pipeline cannot be read. Say so; do not guess.';

/** Stand-in for a detail line whose free text named a confidential deal. Never echoes the term. */
export const REDACTED_DETAIL = 'Detail withheld — references a confidential deal.';

/** Stand-in for a loan or bank account named after a confidential deal. Its amounts stay, so every total still adds up. */
export const WITHHELD_NAME = 'Name withheld';
type Scope = ReturnType<typeof confidentialScope>;
/** Only the deal's title, everyday name or address. A name shortened from the title can be another loan's own word
 *  ("Zephyr Point Distribution Loan" beside a deal called "Zephyr"), and a name an owned property carries is excused. */
const cleanName = (t: string, conf: Scope): string => (conf.namedIn(t) ? WITHHELD_NAME : t);
/** A loan or a purchase entity's bank account is often named after the deal before it closes. */
function withCleanNames(s: PortfolioSnapshot, conf: Scope): PortfolioSnapshot {
  if (!conf.any) return s;
  return {
    ...s,
    loans: s.loans.map((l) => ({ ...l, name: cleanName(l.name, conf), counterparty: l.counterparty && cleanName(l.counterparty, conf) })),
    cash: { ...s.cash, largestEntity: s.cash.largestEntity && cleanName(s.cash.largestEntity, conf), entities: s.cash.entities.map((e) => ({ ...e, entity: cleanName(e.entity, conf) })) },
  };
}
/** The debt basis flags quote loan names. */
const basisFlags = (s: PortfolioSnapshot, conf: Scope): string[] =>
  debtBasisIssues(s.dataQuality ?? []).map((t) => (conf.namedIn(t) ? 'A loan does not match between the loan schedule and the property loan balances. Name withheld; see System Health.' : t));
/** Said whenever a list is cut, so a partial list is never read as the whole. */
const cut = (shown: number, total: number): { truncated?: string } => (total > shown ? { truncated: `showing ${shown} of ${total}` } : {});

/** The same, for a tool that returns a bare list. */
const cutNote = (shown: number, total: number): Array<{ note: string }> => (total > shown ? [{ note: `showing ${shown} of ${total}; narrow the query for the rest` }] : []);

/** Shared confidentiality visibility rule for a counterparty (OI-225 refute finding: this was
 *  implemented only in get_relationships and silently absent from search_entities, so the exact
 *  counterparty get_relationships drops was still reachable by name search). One rule, two callers. */
function isConfidentialCounterparty(c: PortfolioSnapshot['counterparties'][number], conf: ReturnType<typeof confidentialScope>): boolean {
  if (!conf.any) return false;
  // Orphaned BY the redaction: a counterparty whose ONLY edges were confidential deals. An orphaned
  // counsel name + market identifies the deal it worked. A node with a surviving property/loan/
  // insurance link stands on its own and is kept (bake-mirror I8, same rule).
  const keptDeals = c.links.deals.filter((id) => !conf.ids.has(id));
  const droppedAny = keptDeals.length !== c.links.deals.length;
  const linkless =
    keptDeals.length === 0 &&
    c.links.properties.length === 0 &&
    c.links.loans.length === 0 &&
    c.links.insurance.length === 0;
  if (droppedAny && linkless) return true;
  // Residue: the node's own free text names a confidential deal.
  // Email and market are not prose: a deal's short name that is a town must not hide every contact there.
  return [c.name, c.firm, c.role, c.notes].some((t) => conf.noteMentions(t)) || [c.email, c.market].some((t) => conf.namedIn(t)) || conf.shortNamed(c.email);
}

const asStr = (v: unknown): string => (v == null ? '' : String(v));
const asNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const norm = (s: string): string => s.toLowerCase().trim();

const ALERT_CATEGORIES: readonly InsightCategory[] = ['debt', 'lease', 'insurance', 'concentration', 'occupancy', 'cash', 'deal', 'data', 'anomaly', 'collections', 'capex'];

// ── tool JSON-schema definitions (sent to Anthropic) ───────────────────────────
export const TOOL_DEFS = [
  {
    name: 'get_portfolio_summary',
    description:
      'Portfolio-level KPIs: total value, NOI, SF, occupancy, weighted cap rate, LTV, WALT, debt, cash, and value/NOI by market. Start here for "summary" / "overview" / "how is the portfolio" questions.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_property',
    description: 'Find one or more properties by name or market and return their full metrics (NOI, cap, DSCR, LTV, value, lender, occupancy).',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Property name, address fragment, or market (e.g. "Easton", "Columbus OH").' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_leases',
    description: 'Query the rent roll. Filter by status, by leases expiring within N months, or by tenant/company. Returns the matching leases (capped).',
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['Active', 'Expiring Soon', 'Expired', 'Vacant', 'Unknown'] },
        expiring_within_months: { type: 'number', description: 'Only leases expiring within this many months (from the as-of date).' },
        company: { type: 'string', description: 'Tenant/company name fragment.' },
        limit: { type: 'number', description: 'Max rows (default 25).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_loans',
    description: 'Debt positions. Filter by direction (borrower = we pay, lender = we receive, internal) or balloon_only. Includes weighted avg rate and annual debt service.',
    input_schema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['borrower', 'lender', 'internal'] },
        balloon_only: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_cash_position',
    description: 'Consolidated cash: total across entities, largest entity, concentration, and per-entity balances.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_deals',
    description: 'Acquisitions pipeline: each deal with stage, market, estimated price, cap rate and IRR. nextAction says only whether one is on file.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_relationships',
    description: 'Counterparties (lenders, carriers, counsel, title, principals, brokers). Filter by kind or name.',
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['lender', 'carrier', 'counsel', 'title', 'broker', 'principal', 'partner'] },
        query: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_alerts',
    description: 'Active portfolio alerts/insights: balloons due, expiring/expired leases, lapsed insurance, cash concentration, low occupancy. Use for "what is at risk / needs attention". Without a category it returns the 15 most severe and a count per category; give a category to list every alert of that kind (e.g. "insurance" for which policies have lapsed).',
    input_schema: { type: 'object', properties: { category: { type: 'string', enum: [...ALERT_CATEGORIES], description: 'One kind of alert, from countByCategory.' } }, additionalProperties: false },
  },
  {
    name: 'search_entities',
    description: 'Fuzzy search across properties, leases, loans, deals, insurance, and counterparties by name. Use when you are not sure which tool fits.',
    input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
  },
  {
    name: 'run_scenario',
    description: 'Recompute portfolio KPIs (value, NOI, cap rate, LTV) under a scenario: Base, Upside, or Downside.',
    input_schema: { type: 'object', properties: { scenario: { type: 'string', enum: ['Base', 'Upside', 'Downside'] } }, required: ['scenario'], additionalProperties: false },
  },
  {
    name: 'search_documents',
    description: 'Search indexed lease/PSA/OM documents and return cited passages (e.g. "renewal option in the Tenant 155 LLC lease"). Name the tenant or property in the query: results from documents whose path names it are ranked first. Each passage carries `doc` (path) and, when present, `alsoIn` (other folders holding the identical passage) and `draft` (true = file name marks a draft/markup/proposal, NOT the executed instrument: say so, and prefer a non-draft passage for contract terms). If no passage states the answer, say it was not found; never assume terms from a different lease. Available on the local server when documents are indexed; returns none on the read-only mirror.',
    input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
  },
  {
    name: 'get_macro',
    description: 'Live macro rate environment from FRED — key US rates (10Y/2Y Treasury, SOFR, Fed Funds, CPI YoY) with current value + period change, plus a 12-month 10Y Treasury trend (low/high, window-dated). Use for refi vs book-rate spread questions, cap-rate-vs-Treasury spread, and "what is the rate environment" framing. The CANONICAL current 10Y is `indicators.DGS10.value` at `asOf` — never quote `tenYearTrend.endDate`-windowed values as the current rate. If the result includes a `dataFreshness` field starting with "SEEDED" (FRED_API_KEY unset), you MUST tell the user the live rate feed is offline before quoting any number — the rates are a static snapshot, not current. Returns "not available on this surface" on the static mirror.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
] as const;

export type ToolName = (typeof TOOL_DEFS)[number]['name'];

// ── executors ──────────────────────────────────────────────────────────────────
const EXECUTORS: Record<ToolName, Exec> = {
  get_portfolio_summary: (s) => {
    // WALT is a "years from now" figure → run-date basis (referenceDate), not the frozen
    // workbook data date. Other KPIs here are level metrics, unaffected by the reference.
    const k = portfolioKpis(s, s.meta.scenario, referenceDate());
    const flags = basisFlags(s, confidentialScope(s));
    // Same investment-only basis as the KPI cells above (ratified 2026-09-23): the market slices
    // must sum to `value` / `noi`, not to a residence-inclusive total beside them.
    const investment = s.properties.filter(isInvestmentProperty);
    // "Report it as other holdings" is the other half of the 2026-09-23 ruling: wherever the investment
    // headline appears, the residence must appear beside it — otherwise `value` disagrees with the
    // workbook's own Portfolio Total by exactly the residence and the model has no reconciling item.
    const otherCount = k.otherHoldingsCount.value ?? 0;
    const otherValue = fmtUsdCompact(k.otherHoldingsValue.value);
    return {
      data: {
        asOf: s.meta.asOf,
        scenario: s.meta.scenario,
        properties: k.propertyCount.value,
        tenants: k.tenantCount.value,
        totalSf: k.totalSf.value,
        value: fmtUsdCompact(k.value.value),
        noi: portfolioNoiText(k),
        weightedCapRate: noiIncompleteNames(k).length > 0 ? `incomplete: ${fmtPct(k.weightedCapRate.value)}` : fmtPct(k.weightedCapRate.value),
        ...(noiIncompleteNames(k).length > 0 ? { noiIncomplete: noiIncompleteNames(k) } : {}),
        occupancy: fmtPct(k.occupancy.value),
        ltv: fmtPct(k.ltv.value),
        // Audit 2026-11-12 HIGH #2: a blank Loan Balance makes LTV incomplete and totalDebt a lower bound.
        totalDebt: ltvIncompleteNames(k).length > 0 ? `at least ${fmtUsdCompact(k.totalDebt.value)} (lower bound)` : fmtUsdCompact(k.totalDebt.value),
        ...(ltvIncompleteNames(k).length > 0 ? { ltvIncomplete: ltvIncompleteNames(k) } : {}),
        totalDebtBasis: TOTAL_DEBT_BASIS,
        ...(affiliateNotesAmountText(k) !== null ? { affiliateNotesExcluded: affiliateNotesAmountText(k) } : {}),
        ...(affiliateIncompleteNames(k).length > 0 ? { affiliateIncomplete: affiliateIncompleteNames(k) } : {}),
        ...(flags.length ? { debtBasisFlags: flags } : {}),
        totalCash: fmtUsdCompact(k.totalCash.value),
        waltYears: k.walt.value,
        valueByMarket: marketAllocation(investment, 'value').map((m) => ({ market: m.market, value: fmtUsdCompact(m.value), pct: fmtPct(m.pct) })),
        noiByMarket: marketAllocation(investment, 'noi').map((m) => ({
          market: m.market,
          noi: fmtUsdCompact(m.value),
          pct: fmtPct(m.pct),
          ...(m.incomplete ? { incomplete: m.incomplete } : {}),
        })),
        // Every market's pct shares the incomplete total, not only the market holding the blank row.
        ...(noiIncompleteNames(k).length > 0
          ? { noiByMarketNote: `incomplete: blank NOI on ${noiIncompleteNames(k).join(', ')} is summed as $0, so every market's NOI share is incomplete` }
          : {}),
        ...(otherCount > 0 ? { otherHoldingsValue: otherValue, otherHoldingsCount: otherCount } : {}),
        note:
          'Counts are investment assets (the "Sepich Portfolio" bundles 8 buildings as one row); SF is Oxford-share.' +
          // Ruling 2026-10-30: NNN-not-absolute rows with $0/blank expenses overstate NOI and cap rate.
          (investment.some(landlordCostsNotSourced)
            ? ` NOI and cap rate include ${investment.filter(landlordCostsNotSourced).length} NNN propert${investment.filter(landlordCostsNotSourced).length === 1 ? 'y' : 'ies'} whose landlord-paid roof, structure and paving costs are not sourced, so they are overstated by those costs.`
            : '') +
          (otherCount > 0
            ? ` Value, NOI, SF and counts EXCLUDE ${otherCount} non-investment holding${otherCount === 1 ? '' : 's'} (the residence), carried separately as other holdings at ${otherValue}; the workbook's own Portfolio Total includes it.`
            : ''),
      },
      refs: [],
    };
  },

  get_property: (s, input) => {
    const q = norm(asStr(input.query));
    const all = s.properties.filter((p) => norm(p.name).includes(q) || norm(p.market).includes(q) || norm(p.type).includes(q));
    const matches = all.slice(0, 8);
    return {
      data: [...matches.map((p) => ({
        name: p.name, market: p.market, type: p.type, sf: p.sf, occupancy: fmtPct(p.occPct),
        // Audit 2026-11-12 HIGH #2: a blank workbook NOI is unknown, never "$0".
        noi: blankGovernorInputs(p).includes('noi') ? BLANK_IN_WORKBOOK : fmtUsdCompact(p.noi),
        capRate: fmtPct(p.capRate), dscr: p.dscr, ltv: propertyLtvLabel(p), affiliateNote: isAffiliateNoteProperty(p),
        ...(blankGovernorInputs(p).length > 0 ? { governorInputsBlank: blankGovernorInputs(p) } : {}),
        value: fmtUsdCompact(p.oxfordValue), lender: p.lender, tenants: p.tenantCount,
        ...(landlordCostsNotSourced(p)
          ? { noiCaveat: 'NNN, not absolute: landlord-paid roof, structure and paving costs are not sourced, so NOI and cap rate are overstated by them' }
          : {}),
      })), ...cutNote(matches.length, all.length)],
      refs: matches.map((p) => ({ type: 'property', id: p.id, label: p.name })),
    };
  },

  get_leases: (s, input) => {
    const status = input.status ? asStr(input.status) : null;
    const within = asNum(input.expiring_within_months);
    const company = input.company ? norm(asStr(input.company)) : null;
    const limit = asNum(input.limit) ?? 25;
    let rows = s.leases;
    if (status) rows = rows.filter((l) => l.status === status);
    if (within !== null) rows = rows.filter((l) => l.monthsToExpiry !== null && l.monthsToExpiry >= 0 && l.monthsToExpiry <= within);
    if (company) rows = rows.filter((l) => norm(l.company ?? l.tenantName).includes(company));
    const total = rows.length;
    rows = rows.slice(0, limit);
    return {
      data: {
        count: total,
        ...cut(rows.length, total),
        leases: rows.map((l) => ({
          tenant: l.company ?? l.tenantName, property: l.propertyKey, unit: l.unit, sf: l.sf,
          annualRent: fmtUsdCompact(l.annualRent), contractAnnualRent: fmtUsdCompact(contractAnnualRent(l)), status: l.status, leaseEnd: l.leaseEnd, monthsToExpiry: l.monthsToExpiry,
        })),
      },
      refs: rows.map((l) => ({ type: 'lease', id: l.id, label: l.company ?? l.tenantName })),
    };
  },

  get_loans: (s, input) => {
    const direction = input.direction ? asStr(input.direction) : null;
    const balloonOnly = input.balloon_only === true;
    const conf = confidentialScope(s);
    const flags = basisFlags(s, conf);
    let rows = withCleanNames(s, conf).loans;
    if (direction) rows = rows.filter((l) => l.direction === direction);
    if (balloonOnly) rows = rows.filter((l) => l.balloon);
    const d = debtSummary(s.loans);
    return {
      data: {
        externalDebt: fmtUsdCompact(d.externalDebt),
        externalDebtBasis: EXTERNAL_DEBT_BASIS,
        ...(d.affiliateDebt > 0 ? { affiliateNotesExcluded: fmtUsdCompact(d.affiliateDebt) } : {}),
        ...(flags.length ? { debtBasisFlags: flags } : {}),
        weightedAvgRate: fmtPct(d.weightedAvgRate, 2),
        annualDebtService: fmtUsdCompact(d.annualDebtService),
        loans: rows.map((l) => ({
          name: l.name, direction: l.direction, counterparty: l.counterparty,
          balance: fmtUsdCompact(l.absBalance), rate: fmtPct(l.rate, 2), maturity: l.isDemand ? 'Demand' : l.maturity,
          monthsToMaturity: l.monthsToMaturity, balloon: l.balloon, status: loanStatusLabel(l.status),
        })),
      },
      refs: rows.filter((l) => l.name !== WITHHELD_NAME).map((l) => ({ type: 'loan', id: l.id, label: l.name })),
    };
  },

  get_cash_position: (s) => {
    const { cash } = withCleanNames(s, confidentialScope(s));
    return {
      data: {
        total: fmtUsdCompact(cash.totalCash),
        largestEntity: cash.largestEntity,
        concentrationTopPct: fmtPct(cash.concentrationTopPct),
        entities: cash.entities.map((e) => ({ entity: e.entity, balance: fmtUsdCompact(e.currentBalance), pctOfPortfolio: fmtPct(e.pctOfPortfolio), trend: e.trend })),
      },
      refs: cash.entities.filter((e) => e.entity !== WITHHELD_NAME).map((e) => ({ type: 'cashEntity', id: e.id, label: e.entity })),
    };
  },

  get_deals: (s) => {
    const visible = s.deals.filter((d) => !d.confidential);
    return {
      data: visible.map((d) => ({
        name: d.name, stage: d.stage, market: d.market, sf: d.sf, estPrice: fmtUsdCompact(d.estPrice),
        capRate: fmtPct(d.capRate, 2), irr: fmtPct(d.irr),
        nextAction: d.nextAction ? NOTE_ON_FILE : null,
      })),
      refs: visible.map((d) => ({ type: 'deal', id: d.id, label: d.shortName ?? d.name })),
    };
  },

  get_relationships: (s, input) => {
    if (dealListIncomplete(s)) return { data: { error: PIPELINE_DOWN }, refs: [] };
    const kind = input.kind ? asStr(input.kind) : null;
    const q = input.query ? norm(asStr(input.query)) : null;
    const conf = confidentialScope(s);
    let rows = s.counterparties.filter((c) => !isConfidentialCounterparty(c, conf));
    if (kind) rows = rows.filter((c) => c.kind === kind);
    if (q) rows = rows.filter((c) => norm(c.name).includes(q) || norm(c.firm ?? '').includes(q));
    const total = rows.length;
    rows = rows.slice(0, 20);
    return {
      data: [...rows.map((c) => ({ name: c.name, kind: c.kind, firm: c.firm, role: c.role, email: c.email, market: c.market })), ...cutNote(rows.length, total)],
      refs: rows.map((c) => ({ type: 'counterparty', id: c.id, label: c.name })),
    };
  },

  get_alerts: (s, input) => {
    // Alert day-counts and near-term exposure track the run date, not the workbook data date.
    const ref = referenceDate();
    const conf = confidentialScope(s);
    const own = withOwnedInsurance(withCleanNames(withoutNotes(s), conf), conf);
    const raw = evaluateConditions(own.snapshot, { referenceDate: ref });
    const r = revenueAtRisk(s.leases, ref);
    // Confidentiality pass BEFORE anything is derived. Every count, ref and row below comes off the
    // filtered list: reporting `count: 3` beside two visible alerts would itself disclose that a
    // third deal exists and is being withheld.
    const insights = !conf.any
      ? raw
      : raw
          // The deal's own alerts, by id — the only case where dropping the row is correct: the row
          // IS the confidential deal, so no redacted version of it is safe to keep.
          .filter((i) => !(i.entityType === 'deal' && i.entityId && conf.ids.has(i.entityId)))
          // TITLE is deliberately not checked here (2nd refute pass, 2026-09-10 — an earlier
          // version of this function did, and that was itself the bug). A title is built from the
          // entity's own name. An insurance title also used the typed Property and Coverage cells, which
          // withOwnedInsurance has already replaced or dropped. A surviving row's title can only coincide with
          // a confidential deal's name/shortName by substring accident (shortName "Easton" landing
          // inside "29000 Information Lane, Easton MD"), never by actually referencing the deal.
          // Redacting that title bought NOTHING: the identical canonical name is already reachable
          // unfiltered via get_property/get_leases in the very same conversation (a loan or bank account that
          // carries a deal's own name is renamed before this, as in get_loans and get_cash_position), so a
          // model that wanted it could just ask — while the redacted stand-in string was itself a
          // distinguishing "something is being withheld right here" tell, and (the actual defect
          // that pass caught) blanking `detail` alongside a title-only hit destroyed real content —
          // once a covenant-breach DSCR detail — that had already been proven clean.
          //
          // DETAIL is checked as a second line of defence. The one typed note it could quote, a deal's next
          // action, was already replaced above. Redact-in-place, not drop: the row stays counted, so a real
          // alert about an unrelated entity is never silently denied.
          .map((i) => (conf.mentions(i.detail) ? { ...i, detail: REDACTED_DETAIL } : i));
    // A renamed loan's id is made from its typed name, so it gives no ref, as in get_loans.
    const renamed = new Set(own.snapshot.loans.filter((l) => l.name === WITHHELD_NAME).map((l) => l.id));
    const refs: EntityRefLite[] = insights
      .filter((i) => i.entityType && i.entityId && i.entityType !== 'cashEntity' && !(i.entityType === 'loan' && renamed.has(i.entityId)))
      .map((i) => ({ type: i.entityType as EntityRefLite['type'], id: i.entityId!, label: i.title }));
    // Asked for one category, all of it: a list cut at 15 read as complete ("which policies lapsed?").
    const category = ALERT_CATEGORIES.find((c) => c === input.category) ?? null;
    const wanted = category === null ? insights : insights.filter((i) => i.category === category);
    const shown = wanted.slice(0, category === null ? 15 : 60);
    const byCategory: Record<string, number> = {};
    for (const i of insights) byCategory[i.category] = (byCategory[i.category] ?? 0) + 1;
    const unseen = insights.length > shown.length && category === null;
    return {
      data: {
        count: insights.length,
        countByCategory: byCategory,
        ...(category === null ? {} : { category, countInCategory: wanted.length }),
        ...(wanted.length > shown.length
          ? { truncated: `showing ${shown.length} of ${wanted.length}, most severe first. ${unseen ? 'For every alert of one kind, call get_alerts again with that category; do not present this list as complete.' : 'Say the list is partial.'}` }
          : {}),
        critical: insights.filter((i) => i.severity === 'critical').length,
        warnings: insights.filter((i) => i.severity === 'warning').length,
        revenueExposedNext90d: fmtUsdCompact(r.within90dRent),
        coverage: INSURANCE_ALERT_COVERAGE,
        noMatchedPolicyFor: own.noMatchedPolicyFor,
        alerts: shown.map((i) => ({ severity: i.severity, category: i.category, title: i.title, detail: i.detail })),
      },
      refs,
    };
  },

  search_entities: (s, input) => {
    const q = norm(asStr(input.query));
    if (!q) return { data: [], refs: [] };
    // Refute finding (HIGH): get_relationships' confidentiality rule (orphaned-link + free-text
    // residue) was implemented ONLY there — the same withheld counterparty, and any counterparty
    // whose own name/firm/role/notes named a confidential deal, was still reachable via search.
    const conf = confidentialScope(s);
    const refs: EntityRefLite[] = [];
    for (const p of s.properties) if (norm(p.name).includes(q)) refs.push({ type: 'property', id: p.id, label: p.name });
    for (const l of s.leases) if (norm(l.company ?? l.tenantName).includes(q)) refs.push({ type: 'lease', id: l.id, label: l.company ?? l.tenantName });
    for (const l of withCleanNames(s, conf).loans) if (l.name !== WITHHELD_NAME && norm(l.name).includes(q)) refs.push({ type: 'loan', id: l.id, label: l.name });
    for (const d of s.deals) if (!d.confidential && norm(d.name).includes(q)) refs.push({ type: 'deal', id: d.id, label: d.name });
    const down = dealListIncomplete(s);
    for (const c of s.counterparties) if (!down && !isConfidentialCounterparty(c, conf) && norm(c.name).includes(q)) refs.push({ type: 'counterparty', id: c.id, label: c.name });
    const top = refs.slice(0, 20);
    return { data: [...top.map((r) => ({ type: r.type, name: r.label })), ...cutNote(top.length, refs.length), ...(down ? [{ note: 'Contacts are left out while the deal pipeline cannot be read.' }] : [])], refs: top };
  },

  run_scenario: (s, input) => {
    const scenario = (asStr(input.scenario) || 'Base') as ScenarioName;
    const a = buildAnalytics(s, scenario, referenceDate());
    const k = a.kpis;
    // Same disclosure as get_portfolio_summary (ratified 2026-09-23): the residence is never shocked and
    // is reported beside the investment headline in every scenario.
    const otherCount = k.otherHoldingsCount.value ?? 0;
    const otherValue = fmtUsdCompact(k.otherHoldingsValue.value);
    return {
      data: {
        scenario,
        value: fmtUsdCompact(k.value.value),
        noi: portfolioNoiText(k),
        weightedCapRate: noiIncompleteNames(k).length > 0 ? `incomplete: ${fmtPct(k.weightedCapRate.value)}` : fmtPct(k.weightedCapRate.value),
        ...(noiIncompleteNames(k).length > 0 ? { noiIncomplete: noiIncompleteNames(k) } : {}),
        ltv: fmtPct(k.ltv.value),
        ...(ltvIncompleteNames(k).length > 0 ? { ltvIncomplete: ltvIncompleteNames(k) } : {}),
        ...(otherCount > 0 ? { otherHoldingsValue: otherValue, otherHoldingsCount: otherCount } : {}),
        note:
          (scenario === 'Base' ? 'Workbook figures.' : 'Modeled — derived from scenario factors.') +
          (otherCount > 0 ? ` Value/NOI exclude ${otherCount} non-investment holding${otherCount === 1 ? '' : 's'} (the residence), carried unshocked as other holdings at ${otherValue}.` : ''),
      },
      refs: [],
    };
  },

  search_documents: (_s, input) => ({
    // Fallback (no document index on this surface, e.g. the mirror). The live server injects a real
    // searcher via the agent; see server/sources/documents.ts.
    data: { query: asStr(input.query), result: 'No documents are indexed on this surface.' },
    refs: [],
  }),

  get_macro: () => ({
    // Fallback (no live macro provider injected on this surface). The live server injects a real
    // provider via the agent (server/macro/getMacro.ts); see server/ai/agent.ts macroProvider opt.
    data: { result: 'Live macro is not available on this surface.' },
    refs: [],
  }),
};

export function runTool(name: string, snapshot: PortfolioSnapshot, input: Record<string, unknown>): ToolResult {
  const exec = (EXECUTORS as Record<string, Exec | undefined>)[name];
  if (!exec) return { data: { error: `Unknown tool: ${name}` }, refs: [] };
  try {
    return exec(snapshot, input);
  } catch (e) {
    return { data: { error: `Tool ${name} failed: ${e instanceof Error ? e.message : String(e)}` }, refs: [] };
  }
}
