<div align="center">

# Oxford Command Center — "The Brain"

**A local-first investment-intelligence dashboard for a private industrial real-estate portfolio.**
One reconciled, cross-linked view over acquisitions, owned assets, debt, cash, leases, insurance,
taxes, tasks and macro conditions — built on a live Excel workbook and a SQLite financial warehouse.

[![CI](https://github.com/ZeOoba/oxford-command-center/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeOoba/oxford-command-center/actions/workflows/ci.yml)
[![Test order fragility](https://github.com/ZeOoba/oxford-command-center/actions/workflows/order-fragility.yml/badge.svg)](https://github.com/ZeOoba/oxford-command-center/actions/workflows/order-fragility.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)
![Node](https://img.shields.io/badge/node-%3E%3D20-339933)

</div>

> [!IMPORTANT]
> This is an internal, single-firm tool. It is not a product, has no multi-tenant auth and no
> public API. The primary surface runs on one workstation (`127.0.0.1`); a read-only static mirror
> runs on Cloudflare Pages behind Cloudflare Access. Firm data never lives in this README.

## Contents

- [What it is](#what-it-is)
- [Architecture](#architecture)
- [How it works](#how-it-works)
- [Tech stack](#tech-stack)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Scripts](#scripts)
- [Quality gates and CI](#quality-gates-and-ci)
- [Data and confidentiality model](#data-and-confidentiality-model)
- [Static mirror deployment](#static-mirror-deployment)
- [Contributing rules](#contributing-rules)
- [Further reading](#further-reading)

## What it is

The Brain reads the firm's master Excel workbook plus a set of optional live sources (Notion,
HubSpot, Microsoft 365 Graph, a QuickBooks CSV export, FRED macro series, a local lease/document
corpus and the Oxford Edge market pipeline) and renders them through a React 19 single-page app.
TypeScript end to end: a Hono server on Node, Zod-validated contracts at every boundary, a
better-sqlite3 warehouse for history, and a streaming tool-using Claude agent behind the Ask panel.

Every live adapter is optional. With a credential unset it returns an empty or seeded result plus a
degradation marker rather than throwing, so the app boots against the workbook alone.

| At a glance | |
|---|---|
| Runs on | One workstation: Brain Server on `127.0.0.1:8911`, Vite client on port 5273 |
| Source of record | The master Excel workbook, read-only |
| History | SQLite warehouse built from property P&L files |
| User edits | `data/overlay.json`, merged over the workbook in memory |
| Remote access | Read-only static mirror on Cloudflare Pages, behind Cloudflare Access |
| AI | Claude models set in [`server/ai/models.ts`](server/ai/models.ts): Opus 5.6 for Ask, comps and lease-quote checks, Sonnet 5.6 for lease extraction, Haiku 5.5 for short text work |
| Merge gate | CI jobs `gate` and `refute-required` must pass on every pull request |

## Architecture

The system has **two data spines by design** plus a read-only mirror. Spine A answers "what is true
now" from the workbook; Spine B answers "how did we get here" from the P&L history.

```mermaid
flowchart TB
    LIVE["Notion deals<br/>M365 tasks"]
    WB[("Master<br/>workbook")]
    QB[("QuickBooks<br/>CSV export")]
    PL[("Property<br/>P&L files")]
    PARSE["Spine A<br/>workbook parser"]
    BRAIN["Spine A<br/>live snapshot"]
    ING["Spine B<br/>P&L ingest"]
    DB[("Spine B: SQLite warehouse<br/>43 migration files (001-043)")]
    ENG["Spine B<br/>analytics engines"]
    BAKE["Mirror bake"]
    PAGES["Cloudflare Pages<br/>behind Access"]
    SRV["Hono server<br/>port 8911"]
    UI["React client<br/>port 5273"]

    LIVE --> PARSE
    WB --> PARSE
    PARSE --> BRAIN
    QB --> BRAIN
    PL --> ING --> DB --> ENG
    BRAIN -->|"captures"| DB
    PARSE --> BAKE --> PAGES
    BRAIN --> SRV
    ENG --> SRV
    SRV -->|"REST and SSE"| UI

    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
    class PARSE,BRAIN,ING,ENG,BAKE,SRV,UI code
    class WB,QB,PL,DB store
    class LIVE,PAGES ext
```
<!-- diagram-verified: 2026-12-22 -->

**Colour key:** blue code · green data · grey external.

The canonical description is
[`architecture/system-overview.md`](architecture/system-overview.md). Deeper diagrams, one per
subsystem, are in [`docs/diagrams/`](docs/diagrams/README.md).

| Spine | Flow | Notes |
|---|---|---|
| **A — Current State** | workbook → `parseWorkbook()` → Zod `PortfolioSnapshot` → overlay and QuickBooks merge → reconcile → REST + SSE → UI | Notion deals and M365 tasks are loaded inside `parseWorkbook()`; `brain.ts` merges the user overlay and the QuickBooks block. Each refresh also captures occupancy, month, insurance and debt rows into Spine B. |
| **B — Time Dimension** | P&L files → `server/warehouse/ingest.ts` → SQLite → engines → `/api/warehouse/*` | Historical NOI, drivers, benchmarks, health/debt scores, tax, insurance, property condition, capital allocation, lease-market positioning and the acquisition-underwriting engine. Also receives Notion/HubSpot acquisition syncs, recorded county sales (shown beside comps, never scored) and Oxford Edge pull-queue state. |
| **Mirror** | `bake-mirror.ts` → `public/*.json` → `vite build` → Cloudflare Pages | No Brain Server and no live warehouse at the edge. Pages Functions serve the Ask panel, Access identity and edge acquisition scoring. |

> [!NOTE]
> `Property.noi` (Spine A, a workbook figure) and the warehouse ledger NOI (Spine B) are
> **independent computations**. `npm run reconcile:noi-crosscheck` ties them out per property and
> fails on material drift (it skips when there is no warehouse file); no engine may consume both without an explicit basis match.

The client exposes **14 rail destinations in five groups** (Command, Assets, Capital, Market,
System) plus two off-rail routes (System Health, the canonical property page), each a lazily loaded
chunk registered in [`src/shell/modules.tsx`](src/shell/modules.tsx). Routing is
`react-router-dom` (`/:moduleId/*`); the command palette indexes every destination and tab.

## How it works

### Refreshing the current state

```mermaid
sequenceDiagram
    participant W as Workbook
    participant B as Brain
    participant P as Parser
    participant D as Warehouse
    participant C as Browser

    W->>B: File saved
    B->>P: parseWorkbook()
    P->>P: Read sheets, load deals and tasks
    P-->>B: Validated snapshot
    B->>B: Merge overlay and QuickBooks, reconcile
    B->>D: Capture occupancy, month, insurance, debt
    B-->>C: SSE snapshot event
    C->>B: GET /api/snapshot
    B-->>C: Full snapshot
    C->>C: buildAnalytics()
```
<!-- diagram-verified: 2026-12-22 -->

The server watches the workbook file and re-parses it after each save, at startup, and on
`POST /api/refresh`. The SSE event only tells the browser to refetch; it carries a reason and data-quality
flags, not the snapshot. If a parse fails, finds no leases, or is missing more than a quarter of the
previous leases (the anomaly floor), the server keeps serving the last good snapshot and skips the warehouse capture. Edits made in the UI go to
`data/overlay.json` and re-merge without a re-parse. Details:
[Spine A refresh](docs/diagrams/README.md#spine-a-refresh-sequence).

### Building the history

```mermaid
flowchart TB
    RUN(["npm run<br/>warehouse:backfill"])
    PL[("Property<br/>P&L files")]
    ING["Detect, parse<br/>and map accounts"]
    Q{"Safe to<br/>commit?"}
    REV["Pending review<br/>Data > Imports"]
    LED[("Ledger")]
    OTH["Captures, syncs<br/>and importers"]
    HIST[("Other warehouse<br/>tables")]
    ENG["Analytics engines"]
    API["/api/warehouse/*"]

    RUN --> ING
    PL --> ING
    ING --> Q
    Q -->|"yes"| LED
    Q -->|"no"| REV
    REV -->|"resolved and<br/>approved"| LED
    OTH --> HIST
    LED --> ENG
    HIST --> ENG
    ENG --> API

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    class RUN actor
    class ING,OTH,ENG,API code
    class PL,LED,HIST store
    class Q,REV gate
```
<!-- diagram-verified: 2026-12-22 -->

A P&L file commits on its own only when its property is recognised, detection confidence is at least
0.85, every account maps to a classification and the sign convention is clear. Other P&L files
wait for review in the Data module. Approval can accept low confidence, but unmapped accounts and sign
issues must be resolved first, and an empty batch, an unresolved property or an older version can only be
rejected. Unrecognised files are skipped, and PDF and CSV files are not supported.

Engines compute on request from the ledger and the other warehouse
tables; most results are not stored. Details:
[Spine B warehouse](docs/diagrams/README.md#spine-b-warehouse).

### Publishing the mirror

```mermaid
flowchart TB
    TASK(["Hourly and<br/>06:45 task"])
    LATCH{"Gate latch<br/>clear?"}
    ROOT["Sync build root<br/>to origin/main"]
    PRE{"Live site behind<br/>Access?"}
    BUILD["npm run<br/>build:mirror"]
    PUB["wrangler<br/>pages deploy"]
    PAGES["Cloudflare Pages"]
    POST{"Every URL still<br/>behind Access?"}
    OK["Deploy verified"]
    FAIL["Fail the run<br/>and alert"]
    LOCK["Open latch,<br/>lock site down"]

    TASK --> LATCH
    LATCH -->|"yes"| ROOT --> PRE
    LATCH -->|"no"| FAIL
    PRE -->|"yes"| BUILD --> PUB --> PAGES --> POST
    PRE -->|"no"| FAIL
    POST -->|"yes"| OK
    POST -->|"no"| FAIL
    FAIL -->|"content was served"| LOCK

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
    class TASK actor
    class ROOT,BUILD,PUB,OK code
    class PAGES ext
    class LATCH,PRE,POST gate
    class FAIL,LOCK stop
```
<!-- diagram-verified: 2026-12-22 -->

The mirror never builds from a working checkout: it uses an isolated build root reset to
`origin/main`. The Access gate is checked on the live site before confidential data is baked, and
again on every published URL afterwards. Repeats of the same ordinary failure alert only every third
time; Access failures always alert. See [Static mirror deployment](#static-mirror-deployment)
for the steps and [the detailed diagrams](docs/diagrams/README.md#mirror-deploy-and-daily-brief).

### Getting a change to main

```mermaid
flowchart TB
    DEV(["Developer or agent"])
    LOCAL["npm run gate<br/>run by hand"]
    CM["commit-msg hook"]
    PP["pre-push hook"]
    PR["Pull request"]
    G["gate<br/>required"]
    R["refute-required<br/>required"]
    E["e2e<br/>advisory"]
    MAIN["Merge to main"]
    MIR["Next hourly<br/>mirror deploy"]

    DEV --> LOCAL --> CM --> PP --> PR
    PR --> G --> MAIN
    PR --> R --> MAIN
    PR --> E
    E -.->|"does not block"| MAIN
    MAIN --> MIR

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    class DEV actor
    class PR,MAIN,MIR code
    class LOCAL,CM,PP,G,R,E gate
```
<!-- diagram-verified: 2026-12-22 -->

**Colour key for these diagrams:** purple trigger · blue code · green data · grey external · amber
check · red blocked.

CI has no access to the workbook or the P&L files, so `gate:ci` cannot run the four data-backed steps;
run the full `npm run gate` locally before pushing. Two of the four skip when there is no warehouse file,
as in a fresh worktree; `REQUIRE_LIVE_WAREHOUSE=1` turns that skip into a failure. A merge to `main` reaches the mirror at the next
hourly run. Details: [CI and gates](docs/diagrams/README.md#ci-and-gates).

## Tech stack

| Layer | Technology |
|---|---|
| Language | TypeScript (strict, `noUncheckedIndexedAccess`), Node >= 20 (CI on Node 24); Python >= 3.8 for the pre-push confidentiality scanner |
| Client | React 19, Vite 6, TanStack Query + React Virtual, react-router-dom, React Aria Components, Tailwind CSS 4, visx, framer-motion, cmdk, PWA via `vite-plugin-pwa` |
| Server | Hono on `@hono/node-server`, chokidar file watching, Server-Sent Events |
| Data | ExcelJS (workbook + P&L parsing), better-sqlite3 (WAL) warehouse, sqlite-vec + `@huggingface/transformers` local embeddings for document search, pdf-parse / mammoth |
| Contracts | Zod schemas in `src/contracts/` shared by server and client |
| AI | Anthropic Messages API over `fetch`; streaming tool-using agent with a deterministic no-key fallback |
| Edge | Cloudflare Pages + Pages Functions, Cloudflare Access (JWT verified at the edge), Wrangler |
| Testing | Vitest (jsdom, forks pool), Testing Library, Playwright + axe-core |
| Tooling | ESLint 9 (`--max-warnings 0`), Prettier, tsx, custom governance and drift checks |

## Repository layout

| Path | Contents |
|---|---|
| [`src/`](src/) | React client: `contracts/` (Zod, the typed boundary), `analytics/` (pure derivations), `data/` (Query hooks, SSE wiring, seed fixtures), `brain/` (command palette, drawers, AI panel), `modules/` (destination and panel folders), `shell/` (app shell and module registry), `primitives/`, `charts/`, `tokens/`, `lib/` |
| [`server/`](server/) | Hono backend: `workbook/` (Excel parser), `warehouse/` (Spine B: ingest, engines; 43 SQL migration files in `warehouse/migrations/`, numbered 001-043), `ai/`, `sources/` (Notion, M365, QuickBooks, document index), `macro/` (FRED + seeded fallback), `reconcile/`, `brief/` and `briefing/`, `edge/` (Oxford Edge), `property-financials/` (read-only dataset loader and tax timing), `notion/` (capital write-back), `ar/`, `alerts/`, `insights/`, plus the request-boundary files `host-guard.ts`, `cors-policy.ts`, `access-authz.ts`, `rate-limit.ts` |
| [`functions/`](functions/) | Cloudflare Pages Functions: `api/ai.ts`, `api/whoami.ts`, `api/warehouse/acquisition/score.ts`, shared Access JWT verification in `_shared/` |
| [`scripts/`](scripts/) | Extraction, reconciliation, warehouse backfill/verify/drift/backup, importers, mirror bake and deploy, governance and drift gates, git-hook installers, Windows scheduled-task registration and their PowerShell smoke tests |
| [`architecture/`](architecture/) | Architecture-lock docs plus `ownership.json` / `status.json`, enforced by `scripts/governance-check.ts` |
| [`contracts/`](contracts/) | The ORA shared cross-repo contract (owner: ora-skills; byte-identical copies here and in ora-pm), its schema, stamp and a synthetic crosswalk example. Checked by `npm run check:shared-contract`; real ids live only under `~/.ora-private/`, never here |
| [`config/`](config/) | Ratified, versioned rule files (acquisition ruleset, liquidity policy, lease-market). The replacement-cost table (`replacement-cost.v3.json`) is local-only and gitignored, pinned by keyed HMAC: [docs/ops/rct-runtime-config.md](docs/ops/rct-runtime-config.md) |
| [`tests/`](tests/) | `unit/` (700+ Vitest test files), `e2e/` (Playwright smoke + axe a11y), `py/`, `fixtures/`, `support/` |
| [`docs/`](docs/) | `adr/`, `constitution/`, `diagrams/`, `ops/` runbooks, `roadmap/`, `scheduled-tasks/`, `superpowers/` specs and plans, design notes |
| [`.claude/`](.claude/) | Agent guardrails: PreToolUse hooks (see [`.claude/hooks/README.md`](.claude/hooks/README.md)) and the `refute-financial-change` workflow |
| [`.github/workflows/`](.github/workflows/) | `ci.yml`, `e2e.yml`, `order-fragility.yml`, `full-gate-selfhosted.yml` |
| `data/` | Local runtime state (warehouse, overlay, alert inbox, document index). Mostly gitignored; see [Data and confidentiality model](#data-and-confidentiality-model) |
| `public/` | Static assets and the Pages SPA fallback; bake output lands here and is gitignored |
| `memory/` | `event_log.md`, an append-only decision and change log |

## Getting started

### Prerequisites

- Node.js 20 or newer (CI uses 24) and npm
- Python 3.8 or newer on PATH (`python`, `python3` or `py`): the pre-push confidentiality hook and `npm test` run the shared Python term scanner
- Access to the master workbook (`.xlsx`) and the operator's local data files for live data; a fresh
  clone runs on synthetic stand-ins (see [Data and confidentiality model](#data-and-confidentiality-model))
- Optional: Playwright Chromium (`npx playwright install chromium`) for end-to-end tests
- Optional: Wrangler + a Cloudflare token for mirror deploys

### Install and run

```bash
ORA_ALLOW_SYNTHETIC_SEED=1 npm install   # git hooks via `prepare`; seeds synthetic data via `postinstall`
cp env.example .env    # every key is optional; see below
npm run dev            # Brain Server on :8911 + Vite on :5273
# open http://localhost:5273
```

On the operator's Windows machine, `scripts/register-brain-server-task.ps1` registers a logon task that
starts both processes, so no manual `npm run dev` is needed.

In a git worktree, start from `worktree-env.example` instead so `WAREHOUSE_DB` points at a
per-worktree SQLite file (one WAL writer at a time) and the server port does not collide.

> [!TIP]
> `dev:server` (tsx watch) can intermittently hang before binding its port on a busy machine.
> `npm run dev:server:once` (no watch) is the reliable fallback; restart it after backend edits.

### Environment variables

`env.example` is tracked and holds **names only, never values**; `.env` is gitignored. Every key
either has a working default or disables one feature when unset.

<details>
<summary>Variable names by area</summary>

| Area | Variables |
|---|---|
| Workbook and paths | `WORKBOOK_PATH`, `WORKBOOK_AS_OF`, `REPORT_DATE`, `SNAPSHOT_PATH`, `OVERLAY_PATH`, `ALLOW_EMPTY_OVERLAY`, `FINANCIALS_DIR`, `QUICKBOOKS_CSV`, `OXFORD_EDGE_DIR`, `ORA_PYTHON` |
| Warehouse | `WAREHOUSE_DB`, `WAREHOUSE_BUSY_TIMEOUT_MS` |
| Server and request boundary | `BRAIN_SERVER_PORT`, `BRAIN_ALLOWED_HOSTS`, `BRAIN_HOST_AUTH`, `ACCESS_REQUIRE`, `ACCESS_AUD`, `ACCESS_ISSUER`, `ACCESS_ALLOWLIST`, `ORA_SERVER` |
| Notion | `NOTION_TOKEN`, `NOTION_VERSION`, `NOTION_DEALS_DB`, `NOTION_DEALS_DATA_SOURCE`, `NOTION_DEALS_ID_PROP`, `NOTION_DEALS_NAME_ALIASES`, `NOTION_TENANT_DB`, `NOTION_TENANT_DATA_SOURCE`, `NOTION_CONFIDENTIAL_NAME_PATTERNS`, `NOTION_COUNTY_COMPS_DB`, `NOTION_COUNTY_COVERAGE_DB` |
| HubSpot / Microsoft 365 | `HUBSPOT_TOKEN`, `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID`, `GRAPH_CLIENT_SECRET`, `GRAPH_TOKEN`, `GRAPH_USER` |
| AI | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_EFFORT`, `OM_EXTRACT_MODEL`, `LEASE_EXTRACT_MODEL`, `LEASE_QUOTE_MODEL` |
| Acquisition scoring | `RCT_PIN_KEY` (scoring and the BUY gate fail closed without it) |
| Macro | `FRED_API_KEY` |
| Documents (RAG) | `DOCUMENTS_DIR`, `DOC_INDEX_PATH`, `DOCUMENTS_INCLUDE_DIRS`, `DOCUMENTS_PATH_INCLUDE`, `DOCUMENTS_EXCLUDE`, `DOCUMENTS_ALLOW_UNSCOPED`, `DOCUMENTS_MAX_DEPTH`, `DOCUMENTS_MAX_FILES`, `DOCUMENTS_MAX_FILE_MB`, `DOCUMENTS_MAX_CHUNKS_PER_DOC`, `DOCUMENTS_EMBED_BATCH`, `DOCUMENTS_EMBED_LIMIT`, `DOCUMENTS_DROP_NONLEASE`, `DOCUMENTS_NONLEASE_PATTERNS` |
| Alerts and brief | `ALERT_INBOX_PATH`, `ALERT_STATE_PATH`, `ALERT_CONFIRM_CLEAR_RUNS`, `BRIEF_ENABLED`, `BRIEF_EMAIL_ENABLED`, `BRIEF_HEALTH_PATH`, `BRIEF_OUTBOX_DIR`, `BRIEF_SEND_SCRIPT`, `BRIEF_DASHBOARD_URL` |
| AR | `AR_INBOX`, `AR_MAPPING_CACHE`, `AR_ONLY_LEASES` |
| Mirror and confidentiality | `MIRROR_INCLUDE_CONFIDENTIAL` (process environment only, never `.env`), `BRAIN_BAKE_SOURCE_URL`, `CONFIDENTIAL_TERMS_PATH`, `CONFIDENTIAL_TERMS_ALLOW_PLACEHOLDER` |
| Gates | `REFUTE_BASE` |

</details>

## Scripts

All commands are `npm run <script>`; [`package.json`](package.json) is the source of truth.

| Script | Purpose |
|---|---|
| `dev` | `dev:server` + `dev:web` concurrently |
| `dev:web` / `dev:server` / `dev:server:once` | Vite only / backend under `tsx watch` with a watchdog / backend without watch |
| `build` | `tsc --noEmit` then `vite build` (a `prebuild` step regenerates the confidential-scan types) |
| `preview` | Serve the production build |
| `gate` | Full local gate (see [Quality gates and CI](#quality-gates-and-ci)) |
| `gate:ci` | CI-safe subset of `gate`, plus `build` and `check:bundle` |

<details>
<summary>Quality and checks</summary>

| Script | Purpose |
|---|---|
| `typecheck` | Three `tsc --noEmit` passes: app, `tsconfig.node.json`, `functions/tsconfig.json` |
| `lint` / `format` | ESLint with zero warnings / Prettier write |
| `test` / `test:watch` / `test:coverage` | Vitest single run / watch / with V8 coverage |
| `test:shuffle` | Vitest with shuffled file and test order (fragility canary) |
| `test:e2e` | Playwright smoke + axe accessibility specs |
| `governance` | Validates `CLAUDE.md`, architecture docs, `ownership.json`, `status.json`, duplicate route prefixes |
| `check:dev-css` | Runs the dev-mode CSS pipeline to catch parse errors production minification masks |
| `check:css-tokens` | Every `var(--name)` under `src/` must be defined under `src/` |
| `check:schema-drift` | Cross-checks migration columns, Zod write schemas and bound INSERT/UPDATE arguments |
| `check:shared-contract` | The ORA shared cross-repo contract (`contracts/`, owner ora-skills): schema + stamp, governor mirrors equal `RATIFIED_GOVERNORS` (read-only), and `entity_xref` types, methods and systems agree across `entity-xref.ts`, the table the migrations produce (applied in memory) and the contract |
| `check:bundle` | Bundle budget: entry < 250 kB gzip, lazy chunks < 60 kB gzip |
| `check:refute` | Financial-decision commits must carry a `Refute-Reviewed:` / `Refute-Skip:` trailer (`--strict` in CI) |
| `golden:ratify` | Re-ratifies the local exact-value regression locks (`golden.local.json`, gitignored) |
| `data:synthetic` | Rebuilds the synthetic stand-in data under `fixtures/synthetic/` |
| `check:rct-pin` | The local replacement-cost table is the pinned ratified table (needs `RCT_PIN_KEY`); `-- --print` prints the pin for re-ratification |
| `generate:confidential-scan-types` | Generates the gitignored `.d.mts` for the pre-push confidentiality scan |
| `hooks:install` | Installs the `pre-push` and `commit-msg` git hooks (also run by `prepare`) |

</details>

<details>
<summary>Reconciliation</summary>

| Script | Purpose |
|---|---|
| `reconcile` | Re-reads the workbook's own totals and asserts derived aggregates match to the dollar (local only) |
| `reconcile:snapshot` | Internal-consistency checks on the local snapshot, no workbook I/O (CI uses the synthetic one) |
| `reconcile:leases` | Cross-checks lease data against Notion |
| `reconcile:noi-crosscheck` | Spine A vs Spine B NOI tie-out per property (local only) |
| `reconcile:pf` | Reports gaps between the snapshot and the Property Financials dataset; warns only, never fails on a gap |

</details>

<details>
<summary>Warehouse, imports and calibration</summary>

| Script | Purpose |
|---|---|
| `extract` | Parse the workbook to the snapshot JSON |
| `warehouse:backfill` | Populate the SQLite warehouse from the P&L files |
| `warehouse:verify` | Fresh SQLite in a temp dir, full ingest, assertions (never touches the live DB) |
| `warehouse:drift` | Compare the live warehouse against a fresh re-ingest |
| `warehouse:import-loss-runs` | Import insurance loss-run / policy data (replaces placeholder fixtures, see [`docs/placeholder-data.md`](docs/placeholder-data.md)) |
| `warehouse:import-pca` | Import the property-condition (PCA) register |
| `leases` | Lease pilot: read signed leases, verify each term by hand, then compute notice and rent dates (separate database in `data/lease-pilot/`) |
| `lease-market:ingest` / `lease-market:compute` | Ingest lease-market feed data / compute positioning |
| `calibration:propose` / `calibration:promote` | Propose and promote calibration parameter changes |
| `xref:seed` | Report unlinked lease-market entities; `-- --write` mirrors config-blessed links |
| `backup` / `backup:verify` | Encrypted warehouse backup / restore verification; needs `BACKUP_KEY_HEX` |
| `index:docs` | Build the local document-search index from `DOCUMENTS_DIR` |

</details>

<details>
<summary>Mirror and worktrees</summary>

| Script | Purpose |
|---|---|
| `bake` | Bake `public/snapshot.json` + `public/macro.json` (redacted by default) |
| `build:mirror` | `bake`, `check:rct-pin` (before anything is bundled), `build`, then roster-scan the built `dist/` (REDACTED mode, `scripts/scan-mirror-dist.ts`) |
| `deploy:mirror` | Manual, REDACTED-only deploy via `scripts/deploy-mirror-manual.ps1`: refuses if a FULL-mode variable is set or the canonical gate latch is open, runs the pre- and post-deploy Access probes around a bounded `wrangler pages deploy`, and contains on an observed exposure; the scheduled FULL deploy uses `scripts/deploy-mirror.ps1` instead |
| `worktree -- <add\|remove\|prune>` | Junction-safe worktree management (`scripts/safe-worktree.ts`) |

</details>

## Quality gates and CI

**Every commit must leave `npm run gate` green.** Never bypass with `--no-verify`.

| Step | `gate` (local) | `gate:ci` |
|---|:---:|:---:|
| `governance` | yes | yes |
| `typecheck` | yes | yes |
| `lint` | yes | yes |
| `check:dev-css` | yes | yes |
| `check:css-tokens` | yes | yes |
| `check:schema-drift` | yes | yes |
| `check:shared-contract` | yes | yes |
| `test` | yes | yes |
| `reconcile:snapshot` | yes | yes |
| `reconcile` | yes | — |
| `reconcile:noi-crosscheck` | yes | — |
| `warehouse:verify` | yes | — |
| `warehouse:drift` | yes | — |
| `build` | — | yes |
| `check:bundle` | — | yes |

The four local-only steps need the workbook, the P&L corpus or a built warehouse, which never leave firm
machines. `reconcile:noi-crosscheck` and `warehouse:drift` skip, and pass, when no warehouse file exists
unless `REQUIRE_LIVE_WAREHOUSE=1` is set.
`tests/unit/gate-scripts.test.ts` fails if `gate:ci` stops being exactly `gate` minus those four
steps plus `build` and `check:bundle`.

### Refute requirement for financial-decision code

A change to financial-decision source (engine math, scoring, NOI, collections conditions, the
financial overlay, acquisition contracts and similar) must carry its **own** commit trailer:

```text
Refute-Reviewed: wf_<run id>     # the refute-financial-change adversarial workflow ran on it
Refute-Skip: <justification>     # rare, justified exemption
```

`server/` and `scripts/` are **default-deny**: every path there is financial-decision source unless
explicitly allow-listed in `scripts/check-refute-required.ts`. Attestation is per commit, not per
range, and merge commits are inspected too. Squash merges must carry the union of the branch's
trailers. Doctrine: [`architecture/coding-standards.md`](architecture/coding-standards.md).

### Workflows

| Workflow | Trigger | What it runs |
|---|---|---|
| [`ci.yml`](.github/workflows/ci.yml) | push to `main`, every PR | Job `gate`: `npm run gate:ci`. Job `refute-required` (PRs): `check:refute --strict` against the PR head. Runs on GitHub-hosted runners by default. Read-only token permissions. |
| [`e2e.yml`](.github/workflows/e2e.yml) | push to `main`, every PR | Playwright smoke and accessibility specs on synthetic data. Advisory: not a required check, so a failure does not block a merge. |
| [`order-fragility.yml`](.github/workflows/order-fragility.yml) | Mondays 09:00 UTC + manual | `npm run test:shuffle` canary (non-blocking) |
| [`full-gate-selfhosted.yml`](.github/workflows/full-gate-selfhosted.yml) | manual only | Full `npm run gate`, for a machine that holds the data corpus |

### Git hooks

Installed by `npm install` (`prepare`) or `npm run hooks:install`:

- **pre-push** — confidentiality scan of every pushed ref (fail-closed; confidential terms via the
  shared Python scanner, then OCC payload checks), a refute-trailer check, and an advisory,
  never-blocking NOI cross-check.
- **commit-msg** — rejects malformed AI `Co-Authored-By:` trailers against an explicit allowlist.

## Data and confidentiality model

- **Source of record** is the master workbook. `warehouse:backfill` rebuilds only the ledger from the
  P&L files; the other warehouse tables need a backup (`npm run backup`). Neither the workbook nor the
  warehouse is ever committed.
- **Gitignored:** `.env`, the SQLite warehouse (`data/warehouse/`), `data/overlay.json` (the main
  user write surface), alert state and inbox, the document index, backups, AR working
  directories, raw lease-market exports, the brief outbox, and all bake output
  (`public/snapshot.json`, `public/macro.json`, `public/warehouse.json`).
- **No real firm data is tracked.** Every real-data file (the portfolio snapshot, the property
  financials dataset, seed deals and counterparties, AR, building-spec, calibration and cost-seg data,
  among others) is listed in
  [`scripts/fixtures/real-data-manifest.json`](scripts/fixtures/real-data-manifest.json) and
  gitignored. The repo ships synthetic stand-ins under `fixtures/synthetic/` with money drawn from a
  public seed, unrelated to real figures. `scripts/ensure-local-data.ts` seeds them on `npm install`
  in CI or with `ORA_ALLOW_SYNTHETIC_SEED=1`, and refuses to seed beside real files. The app, the
  writers and the mirror bake all flag or refuse synthetic data, so it cannot be mistaken for live
  data. Exact-value regression locks for the real data live in gitignored `golden.local.json`
  files (`npm run golden:ratify`). The manifest's `neverTrack` list, the pre-push scan and
  `npm run governance` block any real-data file, or a copy of one, from being committed.
- **Confidential deals** carry `confidential: true`. The mirror bake **redacts them by default**:
  deal records, orphaned counterparties and tasks naming them are dropped. If a roster match
  remains in a field that cannot be dropped, or the roster is unreadable, the redacted bake refuses.
  Including them requires `MIRROR_INCLUDE_CONFIDENTIAL=1` in the real process environment (never
  `.env`) together with `MIRROR_ACCESS_PREPROBE=passed`, which only `scripts/deploy-mirror.ps1`
  sets after its pre-deploy Access probe passes. The REDACTED bake removes stale outputs and
  roster-scans the whole built `dist/` before anything can be deployed.
- **The bake refuses** to publish a degraded deals source or an internally inconsistent snapshot.
- **Request boundary:** host allowlist (DNS-rebinding defense), localhost-only CORS, optional
  Cloudflare Access JWT verification (`ACCESS_REQUIRE=1`), and per-route rate and concurrency
  limits on AI, OM extraction and document search.
- **AI egress:** the agent runs a confidential-roster scan over questions, history and tool
  results; on the mirror, the Ask endpoint refuses model calls when no scan is available.

## Static mirror deployment

The mirror is a read-only copy for remote use: no Brain Server, no live warehouse.

1. `scripts/deploy-mirror.ps1`, registered as a Windows scheduled task by
   `scripts/register-mirror-task.ps1`, runs hourly and at 06:45 local time.
2. It syncs an **isolated build root** hard-reset to `origin/main`, so the deploy never depends on
   the state of a working checkout.
3. Before baking FULL, it **probes the live production target** for the Access gate and refuses to
   bake confidential data if the gate is not proven.
4. It bakes (`bake-mirror.ts`, optional `bake-warehouse.ts`), builds, and deploys with the pinned
   local Wrangler under a bounded timeout, run from the build root so only the build root's
   `functions/` can ship.
5. It then **re-proves the Access gate**: the root, every baked top-level JSON file and every Pages
   Function route, on both the production URL and the per-deployment `*.pages.dev` alias, must
   redirect unauthenticated requests to Cloudflare Access. Any other answer fails the run and
   raises an alert. A failure showing served content opens a gate latch (later runs refuse until
   it is cleared) and swaps the production site for a no-data lockdown page. Before clearing the latch, a
   person must fix Access and delete the failed deployment.

`npm run deploy:mirror` is for a person at a terminal. It deploys the checked-out tree in REDACTED mode
only, with the same gate latch, Access probes, bounded deploy and lockdown containment, but no build
root sync and no alert mail (`scripts/lib/mirror-manual-deploy.ps1`).

> [!WARNING]
> A Cloudflare Access application on the apex domain does not automatically cover per-deployment
> `<hash>.pages.dev` URLs. Both must be listed as Access destinations.

## Contributing rules

Read [`CLAUDE.md`](CLAUDE.md) in full before editing. The essentials:

- **Work in an isolated worktree** (`npm run worktree -- add ...`), with its own `.env` from
  `worktree-env.example`. Claim it in `architecture/status.json`.
- **Stage explicit paths only.** Never `git add -A` or `git add .`; treat every uncommitted file
  you did not create as another writer's work.
- **Architect-owned files** (`CLAUDE.md`, `architecture/`, `package.json`, `tsconfig.json`,
  `vite.config.ts`, `server/index.ts`, `src/contracts/`, `src/analytics/engine.ts`, the warehouse
  `db.ts` / `migrate.ts` / `migrations/`, `scripts/governance-check.ts`) need `review_needed: true`
  in `status.json` and acknowledgment before editing. Ownership map:
  [`architecture/agent-assignments.md`](architecture/agent-assignments.md).
- **Migrations are architect-owned and append-only.** Add a new numbered `.sql` file; never edit
  an applied one, never reuse a number (one historical `017` duplicate is documented in
  [`architecture/database-schema.md`](architecture/database-schema.md)).
- **`config/*.json` files are ratified.** Changes need a version bump and re-ratification, never a
  silent edit. Governor constants are never changed without explicit approval.
- **Financial-decision changes** need a `Refute-Reviewed:` trailer from the refute workflow.
- **PRs** use `type(scope): description`, must have a green gate, and are squash-merged by convention. Never
  force-push `main`.

## Further reading

| Document | Topic |
|---|---|
| [`architecture/system-overview.md`](architecture/system-overview.md) | Spines, server, client, module map, static mirror |
| [`architecture/api-contracts.md`](architecture/api-contracts.md) | REST and SSE contracts |
| [`architecture/database-schema.md`](architecture/database-schema.md) | Warehouse schema and migration history |
| [`architecture/coding-standards.md`](architecture/coding-standards.md) | Coding standards and refute doctrine |
| [`architecture/system-of-record.md`](architecture/system-of-record.md) | Which source owns which fact |
| [`architecture/agent-assignments.md`](architecture/agent-assignments.md) | Roles and file ownership |
| [`docs/adr/`](docs/adr/README.md) | Architecture decision records |
| [`docs/constitution/ENGINEERING_CONSTITUTION.md`](docs/constitution/ENGINEERING_CONSTITUTION.md) | Engineering constitution |
| [`docs/diagrams/`](docs/diagrams/README.md) | Detailed diagrams by subsystem |
| [`.claude/hooks/README.md`](.claude/hooks/README.md) | Agent guardrail hooks |
| [`CHANGES.md`](CHANGES.md) / [`CHANGELOG.md`](CHANGELOG.md) | Change history |
