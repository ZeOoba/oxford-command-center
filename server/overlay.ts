import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { z } from 'zod';
import type { PortfolioSnapshot, DealStage, TenantArrears } from '../src/contracts/index';
import { Task, RenewalStage, CompSet, AcquisitionInput } from '../src/contracts/index';
import type { LeaseRunAssumptions } from '../src/contracts/lease-run';
import { parseAsOfDate } from '../src/lib/as-of-date';
import { coerceNonNegMoney, isClearAmount } from '../src/lib/money';
import { deriveArBalances } from './ar/derive-ar-balances';
import type { ArOnlyLease } from './ar/ar-only-leases';
import { renameWithRetry } from './lib/rename-retry';
import { recordOverlayEdit } from './edit-audit';

/**
 * Write-back overlay (Phase 5). The master workbook is canonical and READ-ONLY, so user
 * mutations — deal-stage advances and created tasks — persist to a local JSON overlay and are
 * merged onto each freshly-parsed snapshot. The workbook is never written. The deployed mirror is
 * read-only (no server, no overlay). Decision 2026-06-03: local JSON overlay over Notion/workbook.
 */
export interface Overlay {
  /** dealId → overridden stage. */
  dealStages: Record<string, string>;
  /** User-created tasks (appended to the workbook's checklist). */
  tasks: Task[];
  /** leaseId → renewal pipeline stage. */
  renewalStages: Record<string, RenewalStage>;
  /** tenantId (slug) → free-text note. */
  tenantNotes: Record<string, string>;
  /** dealId → cached AI-sourced comp research. */
  dealComps: Record<string, CompSet>;
  /** dealId → Acquisition Workbench underwriting inputs. */
  acquisitionInputs: Record<string, AcquisitionInput>;
  /** propertyId → annual NOI budget target (Phase 3 ②). */
  noiBudgets: Record<string, number>;
  /** leaseId → AR aging buckets (audit Fix #2 — collections monitoring). */
  tenantArrears: Record<string, TenantArrears>;
  /** propertyId → overridden lease-run assumptions (partial; merged onto the spec defaults). */
  leaseRunAssumptions: Record<string, Partial<LeaseRunAssumptions>>;
  /**
   * Phase 3 — user-supplied market rents for the under-market gap signal (L-4) and rent-forecast
   * renew_at_market scenario. Keyed by leaseId (precedence) or propertyKey. $/SF PSF annual.
   * Overlay-only — no external API is used or planned. Coerced via coerceNonNegMoney on load
   * (negative/junk → 0) to prevent a hand-edited value from fabricating a spurious market-rent.
   */
  marketRents: Record<string, number>;
}
export const EMPTY_OVERLAY: Overlay = { dealStages: {}, tasks: [], renewalStages: {}, tenantNotes: {}, dealComps: {}, noiBudgets: {}, tenantArrears: {}, acquisitionInputs: {}, leaseRunAssumptions: {}, marketRents: {} };

// Resolved at CALL time (not module load) so a late process.env.OVERLAY_PATH — set by tests for
// isolation, or by the harness after load-env runs — is honored. Production behavior is unchanged:
// index.ts runs loadEnvFile() before importing this module, so the env value (or the default) is
// identical to the previous module-const at every real call site.
// Exported (refute 2026-07-22 round 3) so a caller that needs to pre-check the file BEFORE calling
// loadOverlay — e.g. scripts/ar-import-headless.ts guarding against an unattended write amplifying a
// corrupt overlay.json into a full reset — resolves the SAME path loadOverlay/saveOverlay use,
// rather than re-deriving (and risking drifting from) the OVERLAY_PATH/default logic.
export function overlayPath(): string {
  return process.env.OVERLAY_PATH ?? join(process.cwd(), 'data', 'overlay.json');
}

/** Result of the pre-flight overlay check — mirrors evaluateAnomalyFloor's discriminated shape so
 *  callers act on data instead of each re-implementing the refusal. */
export type OverlayPrecondition = { refuse: true; reason: string } | { refuse: false; /** The overlay that was judged: use this, never a second read. */ overlay: Overlay };

/**
 * Pre-flight check for any UNATTENDED writer that is about to merge the overlay onto a freshly
 * parsed snapshot (or save the overlay back). Returns a refusal instead of throwing so the caller
 * chooses its own failure mode — process.exit(1) for the CLI writers, throw for ar-import-headless.
 *
 * loadOverlay() deliberately fails OPEN to EMPTY_OVERLAY on anything it cannot read: a defensible
 * default for a UI-driven mutation, and a silent data-loss path for a scheduled writer, since
 * applyOverlay() with an empty overlay ZEROES the enrichment sections (tenantArrears, arBalances,
 * renewalStages, dealComps, marketRents, noiBudgets) in whatever it writes.
 *
 * THREE refusal cases, all of which previously reached loadOverlay() in at least one writer:
 *   1. MISSING file      — added 2026-09-05. The prior guard was `if (existsSync(path)) {...}`, so
 *                          an absent overlay skipped validation entirely and fell straight through
 *                          to the zeroing path. That is exactly what happened when spec v1.7 began
 *                          running `npm run extract` inside a git worktree: data/overlay.json is
 *                          gitignored, `git worktree add` brings tracked files only, and the run
 *                          exited 0 having nulled 44 tenantArrears / 44 arBalances / 2 dealComps /
 *                          1 renewalStages. Only the snapshot task's section-shrink guard caught it.
 *   2. UNPARSEABLE JSON  — a JSON.parse throw.
 *   3. WRONG TOP-LEVEL SHAPE — `null`, `[]`, `0`, `"str"` all parse fine but make loadOverlay()
 *                          fall back to EMPTY_OVERLAY internally, zeroing data via a different
 *                          shape than a parse error.
 *
 *   4. LOADER-DROPPED DOMAIN — added 2026-09-06 after the refute pass. A domain the file visibly
 *                          carries but which does NOT survive parseOverlayRaw's per-entry
 *                          Zod/coercion. Raw JSON looks populated; the merge zeroes it anyway.
 *                          Applies to EVERY caller: for ar-import-headless a dropped domain would
 *                          be cemented into the canonical overlay by its own saveOverlay().
 *      DAMAGED ENTRY     — added 2026-12-24 (entryLosses): one entry the loader drops, or an amount or
 *                          date it cannot read, beside good ones; an unknown section, or a section of
 *                          the wrong type. ar-import-headless saved the file back with that tenant's
 *                          balance missing or 0, after which it looked clean.
 *   5. NO ENRICHMENT AT ALL — expectEnriched callers only (the two snapshot writers, which MERGE
 *                          onto a snapshot). A present, well-formed, wholly empty overlay merges
 *                          exactly like EMPTY_OVERLAY.
 *
 * Cases 4 and 5 judge parseOverlayRaw's OUTPUT, not the raw JSON — the two must agree by
 * construction, because a guard that checks something different from what the loader produces is
 * the bug class this whole function exists to close.
 *
 * Bootstrapping a genuinely new install takes TWO deliberate acts: create the file containing `{}`
 * AND set ALLOW_EMPTY_OVERLAY=1. The missing-file case is NOT bypassable by that variable — the
 * 2026-09-05 incident IS the missing case, and loadEnvFile() fills env vars if absent, so a single
 * stray line in a copied `.env` would otherwise silently re-arm it. When the variable IS honored the
 * run warns loudly, every time, because the bypass is sticky and the snapshot specs copy `.env` into
 * every worktree.
 */
/**
 * Domains whose loss is what "zeroing the snapshot" actually means. A literal list, not
 * `Object.keys(EMPTY_OVERLAY)`, so ADDING a domain does not silently widen the emptiness test.
 *
 * `leaseRunAssumptions` is deliberately EXCLUDED: applyOverlay() never carries it into the snapshot
 * (its consumers — server/briefing/compose.ts and server/warehouse/api.ts — read the overlay live),
 * so its loss cannot change a written snapshot figure. Refute 2026-09-06 confirmed the exclusion is
 * correct and flagged only that it read as an oversight; this comment is the fix.
 */
const ENRICHMENT_DOMAINS = [
  'dealStages', 'tasks', 'renewalStages', 'tenantNotes', 'dealComps',
  'noiBudgets', 'tenantArrears', 'acquisitionInputs', 'marketRents',
] as const;

/** True when a domain holds nothing a merge could carry. A non-null SCALAR counts as empty: the
 *  loader coerces `{"tenantArrears": 0}` to `{}`, so treating a scalar as "populated" (the pre
 *  2026-09-06 fall-through) let junk pass the guard and still zero the snapshot. */
function domainIsEmpty(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v as object).length === 0;
  return true;
}

/** True when EVERY enrichment domain is empty — merging is indistinguishable from EMPTY_OVERLAY. */
function hasNoEnrichment(o: Record<string, unknown>): boolean {
  return ENRICHMENT_DOMAINS.every((k) => domainIsEmpty(o[k]));
}

export function evaluateOverlayPrecondition(
  path: string,
  opts: { expectEnriched?: boolean } = {},
): OverlayPrecondition {
  // MISSING is deliberately NOT bypassable by ALLOW_EMPTY_OVERLAY. The 2026-09-05 incident IS the
  // missing case, and loadEnvFile() fills env vars if absent, so one stray line in a copied `.env`
  // would otherwise re-arm the exact failure. Bootstrapping a genuinely new install therefore takes
  // TWO deliberate acts — create the file, and set the variable — neither reachable by accident.
  if (!existsSync(path)) {
    return {
      refuse: true,
      reason:
        `${path} not found — refusing to proceed (would zero enrichment data: tenantArrears, ` +
        `arBalances, renewalStages, dealComps, marketRents, noiBudgets). The overlay is gitignored ` +
        `local state, so a fresh git worktree or clone will NOT have it: copy it in from the live ` +
        `checkout, or point OVERLAY_PATH at it. To bootstrap a genuinely new install on purpose, ` +
        `create the file containing {} AND set ALLOW_EMPTY_OVERLAY=1 — both, deliberately.`,
    };
  }
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    return {
      refuse: true,
      reason: `${path} is corrupt/unparseable — refusing to proceed (would zero enrichment data). Fix or restore it first. (${e instanceof Error ? e.message : String(e)})`,
    };
  }
  const judged = judgeOverlayText(path, text, opts);
  return judged.refuse ? judged : { refuse: false, overlay: judged.overlay };
}

/**
 * evaluateOverlayPrecondition's judgement of file TEXT already read, returning the loader's output
 * alongside the verdict. Split out (roadmap 2026-10-30 item 1.5) so mutateOverlay can read the file
 * ONCE and judge and parse that same text: a precondition check followed by a separate loadOverlay()
 * is two reads, and loadOverlay fails OPEN to EMPTY_OVERLAY on any error at the second one.
 */
function judgeOverlayText(
  path: string,
  text: string,
  opts: { expectEnriched?: boolean },
): OverlayPrecondition {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return {
      refuse: true,
      reason: `${path} is corrupt/unparseable — refusing to proceed (would zero enrichment data). Fix or restore it first. (${e instanceof Error ? e.message : String(e)})`,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      refuse: true,
      reason: `${path} is valid JSON but not a valid overlay object — refusing to proceed (would zero enrichment data). Fix or restore it first.`,
    };
  }

  // Judge what the LOADER will produce, not the raw JSON. Refute 2026-09-06 (4 of 5 lenses): the
  // per-entry Zod/coercion in parseOverlayRaw drops entries the raw JSON appears to carry, so
  // `{"dealComps":{"d1":{"bogus":true}}}` and `{"tenantArrears":{"x":"oops"}}` passed a raw check
  // and still merged as EMPTY_OVERLAY — the same silent zeroing this guard exists to stop, reached
  // through the loader instead of through a missing file.
  const raw = parsed as Record<string, unknown>;
  const overlay = parseOverlayRaw(parsed as Partial<Overlay>);
  const loaded = overlay as unknown as Record<string, unknown>;

  // DATA-LOSS check — applies to EVERY caller, expectEnriched or not. A domain the file visibly
  // carries that survives the loader as empty is a silent loss regardless of what the caller does
  // next; for ar-import-headless it is worse than a bad read, because its saveOverlay() would then
  // cement the dropped domain into the canonical overlay with no git history to recover from.
  const dropped = ENRICHMENT_DOMAINS.filter((k) => !domainIsEmpty(raw[k]) && domainIsEmpty(loaded[k]));
  if (dropped.length > 0) {
    return {
      refuse: true,
      reason:
        `${path} carries ${dropped.length} domain(s) that do NOT survive validation — refusing to ` +
        `proceed: ${dropped.join(', ')}. The file has entries there, but every one is dropped by the ` +
        `overlay loader's per-entry schema check, so a merge would silently zero those sections. ` +
        `This usually means the overlay was hand-edited, written by an older schema, or truncated. ` +
        `Inspect those domains against the current contracts before re-running.`,
    };
  }

  // The same loss, one entry at a time.
  const lost = entryLosses(raw, overlay);
  if (lost.length > 0) {
    return { refuse: true, reason: `${path} has content the overlay loader would drop or misread (${lost.join(', ')}) — refusing to proceed. Fix it in the file first.` };
  }

  // A PRESENT, well-formed overlay carrying no enrichment at all merges exactly like EMPTY_OVERLAY.
  // Only the SNAPSHOT writers pass expectEnriched: ar-import-headless and migrate-lease-overlay-ids
  // must not, because an empty overlay is legitimate for a writer that is about to POPULATE it.
  if (opts.expectEnriched && hasNoEnrichment(loaded)) {
    if (process.env.ALLOW_EMPTY_OVERLAY === '1') {
      // Never silent: the bypass is sticky (a `.env` line, or `setx`) and the snapshot specs copy
      // `.env` into every worktree, so an operator who set it once must still see it in the log of
      // every later unattended run.
      console.warn(
        `⚠ ALLOW_EMPTY_OVERLAY=1 — proceeding with an EMPTY overlay (${path}). tenantArrears, ` +
        `arBalances, renewalStages, dealComps, marketRents and noiBudgets will be written EMPTY. ` +
        `Unset this variable unless this is a deliberate first-run bootstrap.`,
      );
    } else {
      return {
        refuse: true,
        reason:
          `${path} parses but carries NO enrichment data (every domain empty) — refusing to proceed. ` +
          `Merging it would zero tenantArrears, arBalances, renewalStages, dealComps, marketRents and ` +
          `noiBudgets in the snapshot exactly as a missing overlay would. This is usually a truncated ` +
          `or freshly-bootstrapped overlay, NOT the real one: copy the live checkout's ` +
          `data/overlay.json in, or point OVERLAY_PATH at it. If this install genuinely has no overlay ` +
          `data yet, set ALLOW_EMPTY_OVERLAY=1 to proceed on purpose.`,
      };
    }
  }
  return { refuse: false, overlay };
}

/** Advance path through the pipeline (Refinance/Dead are off-path — set explicitly). */
export const STAGE_FLOW: DealStage[] = ['Sourcing', 'Candidate', 'LOI/PSA', 'Due Diligence', 'Closing', 'Closed'];

export function nextStage(stage: DealStage): DealStage | null {
  const i = STAGE_FLOW.indexOf(stage);
  if (i < 0 || i >= STAGE_FLOW.length - 1) return null;
  return STAGE_FLOW[i + 1]!;
}

/** Coerce a raw sourceFile value to a non-empty string, or null. */
function coerceSourceFile(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Coerce the on-disk tenantArrears map PER BUCKET (via the shared coerceNonNegMoney) so a partial /
 *  hand-edited / legacy / export record yields a contract-valid {d30,d60,d90,d90plus} of non-negative
 *  numbers. overlay.json is the documented QB-AR-export / manual-entry surface (CLAUDE.md §9), NOT
 *  re-parsed through PortfolioSnapshot on the live path, so an AR-aging row legitimately carries a
 *  negative current bucket (a credit) or a currency-formatted string ('$12,500', '1,200.00'). We
 *  SALVAGE per bucket, never drop a balance: dropping the whole record would silently suppress a
 *  co-occurring real 60+ delinquency (refute F3/edges). A non-object record value carries no buckets
 *  (a list included) and is skipped. The SAME coerceNonNegMoney is the in-memory backstop in
 *  conditions.ts, so the load path and the rule agree on exactly one coercion (no string/number asymmetry).
 *
 *  asOfDate/sourceFile are carried through ONLY when the raw record has the key at all (refute
 *  2026-07-22: this loader used to silently DROP both fields on every load, which erased the headless
 *  AR feed's provenance on the very next overlay save and defeated conditions.ts's staleness gate,
 *  whose `'asOfDate' in r` check requires the key's PRESENCE, not just a non-null value, to
 *  distinguish "Track-B-stamped" from "legacy/manual, never stamped"). Adding the key unconditionally
 *  would wrongly promote every pre-existing legacy record into the stamped bucket on next load. */
function parseArrears(raw: unknown): Record<string, TenantArrears> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, TenantArrears> = {};
  for (const [leaseId, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue; // a non-object record value carries no buckets
    const r = v as Record<string, unknown>;
    const entry: TenantArrears = { d30: coerceNonNegMoney(r.d30), d60: coerceNonNegMoney(r.d60), d90: coerceNonNegMoney(r.d90), d90plus: coerceNonNegMoney(r.d90plus) };
    if ('asOfDate' in r) entry.asOfDate = parseAsOfDate(r.asOfDate);
    if ('sourceFile' in r) entry.sourceFile = coerceSourceFile(r.sourceFile);
    out[leaseId] = entry;
  }
  return out;
}

/** Validate a Record overlay map per entry: KEEP entries that parse against `schema`, DROP (with a
 *  visible warning — never silently) those that do not. overlay.json bypasses Zod on the live path,
 *  so a hand-edited or schema-migrated entry could otherwise crash its consumer (scoring/comps);
 *  failing safe (drop + surface) beats passing malformed data downstream. App-written entries are
 *  valid by construction (the write routes Zod-validate), so this is a no-op for normal data. */
function validRecord<S extends z.ZodTypeAny>(raw: unknown, schema: S, label: string): Record<string, z.infer<S>> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, z.infer<S>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const r = schema.safeParse(v);
    if (r.success) out[k] = r.data;
    else console.warn(`overlay: dropping invalid ${label} entry "${k}" (failed its contract)`);
  }
  return out;
}
/** Keep only string-valued entries (free-text maps: dealStages, tenantNotes). */
function stringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === 'string') out[k] = v;
  return out;
}
/** Coerce a propertyId→number budget map through the shared money coercer (negative/junk → 0). */
function coerceBudgets(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) out[k] = coerceNonNegMoney(v);
  return out;
}
/** Keep only entries that parse as a Task; drop+warn the rest. */
function validTasks(raw: unknown): Task[] {
  if (!Array.isArray(raw)) return [];
  const out: Task[] = [];
  for (const t of raw) {
    const r = Task.safeParse(t);
    if (r.success) out.push(r.data);
    else console.warn('overlay: dropping invalid task entry (failed its contract)');
  }
  return out;
}

/**
 * The COERCION half of loadOverlay, split out 2026-09-06 so the pre-flight guard can judge what the
 * loader will actually PRODUCE rather than the raw JSON. The refute pass on PR #311 found that
 * asymmetry to be the surviving half of the very bug class the PR set out to close: content that is
 * present, well-formed and non-empty as raw JSON (`{"dealComps":{"d1":{"bogus":true}}}`,
 * `{"tenantArrears":{"x":"oops"}}`, `{"tasks":{"a":1}}`, ...) passes a raw-JSON check, then loses
 * every entry to the per-entry Zod/coercion below and merges as EMPTY_OVERLAY — zeroing the snapshot
 * at exit 0, exactly as a missing file did. Pure: no I/O, so both the loader and the guard agree by
 * construction instead of by two checks kept in sync by hand.
 */
export function parseOverlayRaw(raw: Partial<Overlay>): Overlay {
  // Every overlay map is coerced/validated here — overlay.json bypasses Zod on the live path, so
  // this is the one place that closes the bypass class for the whole surface. Numeric money fields
  // go through coerceNonNegMoney (never drop a balance); structured maps are per-entry
  // Zod-validated (drop+warn an invalid entry rather than crash its consumer); free-text maps are
  // string-filtered. leaseRunAssumptions is a partial merged onto spec defaults, so it is validated
  // at the merge site, not here.
  return {
    dealStages: stringRecord(raw.dealStages),
    tasks: validTasks(raw.tasks),
    renewalStages: validRecord(raw.renewalStages, RenewalStage, 'renewalStages'),
    tenantNotes: stringRecord(raw.tenantNotes),
    dealComps: validRecord(raw.dealComps, CompSet, 'dealComps'),
    noiBudgets: coerceBudgets(raw.noiBudgets),
    tenantArrears: parseArrears(raw.tenantArrears),
    acquisitionInputs: validRecord(raw.acquisitionInputs, AcquisitionInput, 'acquisitionInputs'),
    leaseRunAssumptions: raw.leaseRunAssumptions ?? {},
    // Phase 3: market rents — coerce per entry via coerceNonNegMoney (negative/junk → 0).
    // A 0 is treated as "absent" by the consumer (marketRentGaps skips 0 market rents).
    marketRents: coerceBudgets(raw.marketRents),
  };
}

export function loadOverlay(): Overlay {
  try {
    if (existsSync(overlayPath())) {
      const o = parseOverlayRaw(JSON.parse(readFileSync(overlayPath(), 'utf8')) as Partial<Overlay>);
      // Raise only. A read must never LOWER the flag: lowering it here let any in-process reader
      // (a lease-run GET, the briefing) re-arm an outside truncation as a valid write base
      // (adversarial review 2026-10-30, C10). Only a publish by mutateOverlay lowers it.
      raiseSeen(overlayPath(), o);
      return o;
    }
  } catch (err) {
    // Corrupt overlay: start clean, which is the defensible default for a UI read (see
    // evaluateOverlayPrecondition). Never silently, though: every enrichment domain now merges empty,
    // and System Health's overlay feed reports the same condition (2026-11-23 review).
    console.warn(
      `⚠ overlay: ${overlayPath()} is unreadable; serving an EMPTY overlay (write-back enrichment merges empty): ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
  return { ...EMPTY_OVERLAY };
}

/**
 * System Health read of the overlay: the file's modified time when it is present and loads whole,
 * null when absent. Throws with the judge's reason when the file is unreadable, the wrong shape, or
 * carries a domain the loader drops. It uses the same judge as the unattended writers, so health and
 * the writers never disagree about what counts as a bad overlay.
 */
export function overlayHealthAt(path: string = overlayPath()): string | null {
  if (!existsSync(path)) return null;
  const judged = judgeOverlayText(path, readFileSync(path, 'utf8'), {});
  if (judged.refuse) throw new Error(judged.reason);
  // A present, well-formed overlay with no enrichment merges exactly like a missing one (the
  // snapshot writers refuse it); health says so instead of grading it fresh (refute round 2).
  // Judged directly, not via expectEnriched, so ALLOW_EMPTY_OVERLAY's warning is not logged per poll.
  if (hasNoEnrichment(judged.overlay as unknown as Record<string, unknown>)) {
    throw new Error(`${path} carries no enrichment data (every write-back domain is empty)`);
  }
  return statSync(path).mtime.toISOString();
}

/** True when the overlay carries nothing at all, leaseRunAssumptions included. */
function isBlank(o: Overlay): boolean {
  return hasNoEnrichment(o as unknown as Record<string, unknown>) && domainIsEmpty(o.leaseRunAssumptions);
}

/**
 * Per path: what the overlay this process last loaded or published there carried. Lets readOverlay and
 * mutateOverlay tell a deliberately empty overlay (never had content, or this process published the
 * empty result itself) from one an outside writer truncated or deleted after this process saw data.
 * Enrichment is tracked apart from content: a file that kept only leaseRunAssumptions is not blank, but
 * it has lost everything the snapshot shows.
 */
interface Seen { content: boolean; enrichment: boolean }
const lastSeen = new Map<string, Seen>();
const seenIn = (o: Overlay): Seen => ({ content: !isBlank(o), enrichment: !hasNoEnrichment(o as unknown as Record<string, unknown>) });

/** Raise only: a read never lowers what this process has seen (see loadOverlay). */
function raiseSeen(path: string, o: Overlay): void {
  const now = seenIn(o);
  const was = lastSeen.get(path);
  lastSeen.set(path, { content: now.content || !!was?.content, enrichment: now.enrichment || !!was?.enrichment });
}

/** True when `o` lacks data this process last saw at `path`. */
function lostSeen(path: string, o: Overlay): boolean {
  const now = seenIn(o);
  const was = lastSeen.get(path);
  return !!was && ((was.content && !now.content) || (was.enrichment && !now.enrichment));
}

/**
 * What a save would silently erase: top-level keys the Overlay shape does not carry, a section of the
 * wrong type (which loads as empty), and per-entry drops inside a domain (a hand edit with one bad
 * entry), plus the values it cannot read (unreadableValues). A writer REWRITES the file, so any of
 * these is gone for good (adversarial review 2026-10-30, C14). judgeOverlayText applies it for every
 * reader and writer except loadOverlay. Reading a money string, and a credit or negative as 0, is the
 * loader's documented contract and is not counted.
 */
function entryLosses(raw: Record<string, unknown>, loaded: Overlay): string[] {
  const out: string[] = [];
  const known = new Set(Object.keys(EMPTY_OVERLAY));
  for (const k of Object.keys(raw)) if (!known.has(k)) out.push(`unknown key "${k}"`);
  const count = (v: unknown) => (Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : 0);
  for (const k of known) {
    const v = raw[k];
    if (v !== undefined && (k === 'tasks' ? !Array.isArray(v) : v === null || typeof v !== 'object' || Array.isArray(v))) {
      out.push(`${k} is not ${k === 'tasks' ? 'a list' : 'an object'}`);
      continue;
    }
    const dropped = count(raw[k]) - count((loaded as unknown as Record<string, unknown>)[k]);
    if (dropped > 0) out.push(`${dropped} ${k} entr${dropped === 1 ? 'y' : 'ies'}`);
  }
  const unreadable = unreadableValues(raw);
  out.push(...unreadable.slice(0, 5));
  if (unreadable.length > 5) out.push(`and ${unreadable.length - 5} more`);
  return out;
}

const ARREARS_BUCKETS = ['d30', 'd60', 'd90', 'd90plus'];

/**
 * Values the loader keeps but gets wrong: an amount it cannot read becomes 0 (a debt that looks paid),
 * and a date it cannot read becomes undated or another day, which decides whether an older report may
 * replace the balance. Names the entry and field, never the value. A record missing some buckets is a
 * legitimate partial record; one with none of them, or with an unknown field, is not.
 */
function unreadableValues(raw: Record<string, unknown>): string[] {
  const out: string[] = [];
  const entries = (k: string) => (raw[k] && typeof raw[k] === 'object' ? Object.entries(raw[k] as Record<string, unknown>) : []);
  for (const k of ['noiBudgets', 'marketRents']) {
    for (const [id, v] of entries(k)) if (!isClearAmount(v)) out.push(`${k} "${id}" is not a readable amount`);
  }
  for (const [id, v] of entries('tenantArrears')) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue; // dropped whole: already counted
    const at = `tenantArrears "${id}"`;
    const fields = Object.entries(v);
    if (!fields.some(([f]) => ARREARS_BUCKETS.includes(f))) out.push(`${at} has no amounts`);
    for (const [f, x] of fields) {
      if (ARREARS_BUCKETS.includes(f)) {
        if (!isClearAmount(x)) out.push(`${at} ${f} is not a readable amount`);
      } else if (f === 'asOfDate') {
        if (x != null && !parseAsOfDate(x)) out.push(`${at} asOfDate is not a readable date`);
      } else if (f === 'sourceFile') {
        if (x != null && typeof x !== 'string') out.push(`${at} sourceFile is not text`);
      } else {
        out.push(`${at} has an unknown field "${f}"`);
      }
    }
  }
  return out;
}

function noteContent(path: string, o: Overlay): void {
  lastSeen.set(path, seenIn(o));
}

// Saves run one at a time, in call order. The rename below retries a transient lock for up to
// ~200 ms; without this queue an older save still retrying could land on top of a newer one and both
// would report true (refute 2026-09-23). Queued, a retrying save holds the next one back instead.
// The queue is re-armed with a swallowed copy of each run, so a run that rejects (mutateOverlay)
// cannot wedge every later save behind it.
let saveQueue: Promise<unknown> = Promise.resolve();

export function saveOverlay(o: Overlay): Promise<boolean> {
  const run = saveQueue.then(() => writeOverlay(o));
  saveQueue = run.catch(() => undefined);
  return run;
}

/** How many times mutateOverlay re-reads and re-applies when another writer publishes mid-write. */
export const MUTATE_MAX_ATTEMPTS = 3;

/**
 * Queued read-modify-write of overlay.json (roadmap 2026-10-30 item 1.5). Inside the save queue it
 * reads the file ONCE, judges and parses that same text, applies `mutate` to it, writes a temp file,
 * re-checks the file's identity just before the rename and starts over (up to MUTATE_MAX_ATTEMPTS)
 * if another writer published in between. Resolves with the overlay exactly as published. A `mutate`
 * that returns the very object it was given changed nothing, so nothing is written.
 *
 * REJECTS, writing nothing, on: a read error (a Windows AV/OneDrive lock), unparseable or wrongly
 * shaped JSON, an entry or key the loader would drop (entryLosses), a file that is empty or missing
 * after this process last saw content in it (a truncation — ALLOW_EMPTY_OVERLAY is deliberately not
 * honoured here), a throwing `mutate`, a failed rename, or persistent contention. There is no
 * fallback to an empty or in-memory base and no retry after the caller is told: a failure is the
 * caller's to surface.
 *
 * Residual windows (writers in ANOTHER process; writers inside this process all queue here): the
 * identity re-check and each rename attempt are separate syscalls, and renameWithRetry may make up
 * to RENAME_MAX_ATTEMPTS of them over ~200 ms, so a rename-publish landing in one of those gaps is
 * overwritten. An editor that rewrites the file IN PLACE keeps its inode, and an equal-size rewrite
 * inside one NTFS mtime tick does not change the identity at all.
 */
export function mutateOverlay(mutate: (o: Overlay) => Overlay): Promise<Overlay> {
  const run = saveQueue.then(() => readModifyWrite(mutate));
  saveQueue = run.catch(() => undefined);
  return run;
}

/**
 * Queued read of overlay.json for a long-lived reader (Brain.refresh). It waits its turn behind
 * pending saves, so it never returns a state older than a write this process already published.
 *
 * Unlike loadOverlay it does not fail open: it REJECTS on what mutateOverlay refuses to write over (an
 * unusable file, an entry or key the loader would drop, saved data that is suddenly gone) and on a read
 * error, and the caller keeps the copy it has. A transient lock is retried first.
 */
export function readOverlay(): Promise<Overlay> {
  const run = saveQueue.then(async () => {
    const path = overlayPath();
    let overlay: Overlay = { ...EMPTY_OVERLAY };
    const text = await readTextWithRetry(path);
    if (text !== null) {
      const judged = judgeOverlayText(path, text, {});
      if (judged.refuse) throw new Error(judged.reason);
      overlay = judged.overlay;
    }
    if (lostSeen(path, overlay)) {
      throw new Error(`${path} is missing or has lost its saved data, but this server last saw data in it. Restore it (or restart the server if the reset was deliberate).`);
    }
    raiseSeen(path, overlay);
    return overlay;
  });
  saveQueue = run.catch(() => undefined);
  return run;
}

export const READ_MAX_ATTEMPTS = 4;
/** The file's text (null when it is missing), waiting out the brief Windows AV/indexer/OneDrive lock
 *  (20, 40, 60 ms) that rename-retry covers for writes. */
async function readTextWithRetry(path: string): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return (await strictIdentity(path)) === null ? null : readFileSync(path, 'utf8');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (attempt >= READ_MAX_ATTEMPTS || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw e;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}

/** Like fileIdentity, but only a MISSING file is null — any other stat error is thrown, so a locked
 *  file is never mistaken for an absent one (which would make an empty overlay the write base). */
async function strictIdentity(path: string): Promise<string | null> {
  try {
    const s = await stat(path, { bigint: true });
    return `${s.ino}:${s.mtimeNs}:${s.size}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * The text to publish, judged with the same loader + entryLosses the next read will apply. A save
 * carrying something that read refuses (e.g. an unvalidated task field from a malformed API call) would
 * otherwise publish, then lock out every overlay writer (adversarial review 2026-10-30 round 2, N1). It
 * judges the TEXT, not the object: a Date in the year 45000 is valid in memory but is written in a form
 * the next read refuses (refute wf_1b42afc9-f6d). Throws when it is refused. Exported for a writer that
 * must know before it saves anything else.
 */
export function publishableText(o: Overlay): string {
  // JSON drops an undefined value, so the text could not show that it is missing.
  for (const [k, section] of Object.entries(o)) {
    const blank = section === undefined ? k : Object.entries(section as object).find(([, v]) => v === undefined)?.[0];
    if (blank !== undefined) throw new Error(`refusing to publish an overlay with a blank value (${section === undefined ? k : `${k} "${blank}"`}).`);
  }
  const text = JSON.stringify(o, null, 2);
  const raw = JSON.parse(text) as Record<string, unknown>;
  const unloadable = entryLosses(raw, parseOverlayRaw(raw as Partial<Overlay>));
  if (unloadable.length > 0) {
    throw new Error(`refusing to publish an overlay the loader would not read back (${unloadable.join(', ')}).`);
  }
  return text;
}

async function readModifyWrite(mutate: (o: Overlay) => Overlay): Promise<Overlay> {
  const path = overlayPath();
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 1; ; attempt++) {
    const before = await strictIdentity(path);
    let base: Overlay;
    if (before === null) {
      if (lostSeen(path, EMPTY_OVERLAY)) {
        throw new Error(`${path} disappeared after this server last saw data in it — refusing to write an empty-based overlay. Restore it first (or restart the server if the reset was deliberate).`);
      }
      base = { ...EMPTY_OVERLAY };
    } else {
      const judged = judgeOverlayText(path, readFileSync(path, 'utf8'), {});
      if (judged.refuse) throw new Error(judged.reason);
      if (lostSeen(path, judged.overlay)) {
        throw new Error(`${path} is empty or has lost its saved data, but this server last saw data in it (truncated?) — refusing to write over it. Restore it first (or restart the server if the reset was deliberate).`);
      }
      base = judged.overlay;
    }
    const next = mutate(base);
    if (next === base) return base;
    const text = publishableText(next);
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${attempt}`;
    try {
      await writeFile(tmp, text);
      if ((await strictIdentity(path)) !== before) {
        if (attempt >= MUTATE_MAX_ATTEMPTS) throw new Error(`${path} kept changing under the write (${attempt} attempts) — not saved.`);
        await rm(tmp, { force: true });
        continue;
      }
      await renameWithRetry(tmp, path, { shouldRetry: async () => (await fileIdentity(path)) === before });
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
    noteContent(path, next);
    recordOverlayEdit(dirname(path), base, next); // edit history; never throws
    return next;
  }
}

/** Which file currently sits at `path` (null when absent). A publish by any writer is a rename onto
 *  the path, so it changes the file id (ino), which is what carries this check: NTFS mtime moves per
 *  timer tick, so an equal-size in-place overwrite inside one tick would not show. Every overlay.json
 *  writer publishes by rename today; one that wrote in place would be invisible here. */
async function fileIdentity(path: string): Promise<string | null> {
  try {
    const s = await stat(path, { bigint: true });
    return `${s.ino}:${s.mtimeNs}:${s.size}`;
  } catch {
    return null;
  }
}

async function writeOverlay(o: Overlay): Promise<boolean> {
  let text: string;
  try {
    text = publishableText(o);
  } catch (e) {
    console.error(`✗ overlay not saved: ${e instanceof Error ? e.message : String(e)}`); // callers only see false
    return false;
  }
  try {
    const path = overlayPath();
    await mkdir(dirname(path), { recursive: true });
    // The queue above only orders saves inside this process; the headless AR feed is another
    // process. If overlay.json changes while this save waits to retry a locked rename, another
    // writer has published, so stand down (return false, as a failed single rename always did)
    // rather than land this older write on top of it.
    const before = await fileIdentity(path);
    // Atomic write (temp file + rename), not a direct writeFile: overlay.json is the canonical
    // mutation store for every write-back this module exposes (deal stages, tasks, notes, NOI
    // budgets, tenantArrears, ...). A crash/power-loss mid-write previously left it truncated, and
    // loadOverlay's corrupt-file handling silently resets to a clean/empty overlay on the NEXT load —
    // refute 2026-07-22 round 2/edges: the headless AR feed added an UNATTENDED scheduled writer on
    // this same path, so that failure mode is no longer gated behind a human UI action. A rename is a
    // single filesystem operation on the same volume — either the old file remains intact or the new
    // one is fully in place; there is no truncated-in-between state to observe.
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, text);
    // Retried on the Windows AV/indexer/OneDrive transient lock (EPERM/EBUSY/EACCES) -- see
    // lib/rename-retry. Exhausted or abandoned retries land in the catch below and return false.
    await renameWithRetry(tmp, path, { shouldRetry: async () => (await fileIdentity(path)) === before });
    return true;
  } catch {
    return false;
  }
}

/**
 * Persist a property's lease-run assumption overrides (confirm-before-write). Merges the patch
 * onto any existing override for the property (so a single field can be edited at a time) and
 * writes the overlay. Returns the resulting partial. Pure of business logic — the engine merges
 * this partial onto the spec defaults. The workbook and warehouse DB are never touched.
 */
export async function setLeaseRunAssumptions(
  propertyId: string,
  patch: Partial<LeaseRunAssumptions>,
): Promise<Partial<LeaseRunAssumptions>> {
  // Through the same queued read-modify-write as Brain's write-backs (item 1.5): the old
  // loadOverlay()-then-saveOverlay() read outside the queue, so a queued Brain write could land
  // between the two and be overwritten, and a corrupt file read as EMPTY became the write base.
  let merged: Partial<LeaseRunAssumptions> = {};
  try {
    await mutateOverlay((o) => {
      merged = { ...(o.leaseRunAssumptions[propertyId] ?? {}), ...patch };
      return { ...o, leaseRunAssumptions: { ...o.leaseRunAssumptions, [propertyId]: merged } };
    });
  } catch (e) {
    throw new Error(`Failed to persist overlay for property ${propertyId}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return merged;
}

/** Merge user mutations onto a freshly-parsed snapshot. Pure — no I/O. `arOnlyLeases` (loaded by the
 *  caller from server/ar/ar-only-leases.ts) only feed the arBalances join; they never enter leases. */
export function applyOverlay(s: PortfolioSnapshot, o: Overlay, arOnlyLeases: readonly ArOnlyLease[] = []): PortfolioSnapshot {
  const deals = s.deals.map((d) => {
    const stage = o.dealStages[d.id];
    return stage && stage !== d.stage ? { ...d, stage: stage as DealStage } : d;
  });
  const tasks = o.tasks.length ? [...o.tasks, ...s.tasks] : s.tasks;
  return { ...s, deals, tasks, renewalStages: o.renewalStages, tenantNotes: o.tenantNotes, dealComps: o.dealComps, noiBudgets: o.noiBudgets, tenantArrears: o.tenantArrears, arBalances: deriveArBalances(s.leases, o.tenantArrears, arOnlyLeases), acquisitionInputs: o.acquisitionInputs, marketRents: o.marketRents };
}
