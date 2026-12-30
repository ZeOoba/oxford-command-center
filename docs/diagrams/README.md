# System diagrams

Subsystem-level companions to the diagrams in the root [`README.md`](../../README.md). Start there for
the overall picture. Each section below names the source files it was checked against.

## Contents

- [Spine A refresh (sequence)](#spine-a-refresh-sequence): workbook to browser, and user edits
- [Server requests](#server-requests): request boundary and the Ask agent
- [Spine B warehouse](#spine-b-warehouse): ingest, other writers, engines, comps
- [Mirror deploy and daily brief](#mirror-deploy-and-daily-brief): scheduled run, build, containment
- [CI and gates](#ci-and-gates): hooks, required checks, what runs by itself

## Spine A refresh (sequence)

Sources: `server/brain.ts`, `server/workbook/parse.ts`, `server/anomaly-floor.ts`,
`server/overlay.ts`, `server/reconcile-runtime.ts`, `server/index.ts`, `src/data/`.

### Parse and adopt

```mermaid
sequenceDiagram
    participant W as Workbook
    participant B as brain.ts
    participant P as parse.ts
    participant X as Notion, Graph
    participant S as Snapshot file

    W->>B: Change, after writes settle
    B->>P: parseWorkbook()
    P->>X: Load tasks, then deals
    X-->>P: Rows, or a degraded marker
    P-->>B: Zod-validated snapshot
    B->>B: Anomaly floor on leases
    B->>B: Merge overlay and QuickBooks
    B->>B: Reconcile, add data-quality flags
    B->>S: Persist, if the gate allows
```
<!-- diagram-verified: 2026-12-22 -->

A refresh also runs at startup and on `POST /api/refresh`. The watcher waits for the file to stop
changing (1.2 s) and then debounces for 0.3 s. A fresh QuickBooks CSV always wins; without one, the
newer of the in-memory block and the saved snapshot's block is kept.

If the parse throws or the anomaly floor refuses, the brain keeps its current snapshot, or loads
the snapshot file on a cold start. The snapshot file (`data/snapshots/portfolio.json`) is local and
gitignored. The brain serves the new snapshot from memory but **declines to write the file** when:

- the Notion deals source is degraded;
- the Microsoft 365 task source is degraded;
- the overlay fails its precondition check;
- the snapshot carries a reconciliation error.

### Capture and notify

```mermaid
sequenceDiagram
    participant B as brain.ts
    participant I as index.ts
    participant D as Warehouse
    participant C as Browser

    B->>I: snapshot event
    I->>D: Occupancy
    I->>D: Month snapshot
    I->>D: Insurance policies
    I->>D: Debt positions
    I-->>C: SSE snapshot event
    C->>C: Invalidate the snapshot query
    C->>I: GET /api/snapshot
    I->>D: Read governors and debt book
    I-->>C: Snapshot and server state
    C->>C: buildAnalytics()
```
<!-- diagram-verified: 2026-12-22 -->

Each capture is guarded separately: one failing is logged and never blocks the refresh. Captures are
skipped for user edits and for fallback refreshes. The browser also refetches every five minutes,
which is how an open mirror tab picks up a new bake.

### User edits

```mermaid
sequenceDiagram
    participant C as Browser
    participant I as index.ts
    participant B as brain.ts
    participant O as overlay.json

    C->>I: POST /api/actions/*
    I->>I: Validate body with Zod
    I->>B: Typed write-back method
    B->>O: Queued read, change, write
    O-->>B: Saved overlay
    B->>B: Re-merge cached parse, reconcile
    B-->>C: SSE snapshot event
    I-->>C: 200, or 500 if the save failed
```
<!-- diagram-verified: 2026-12-22 -->

The workbook is never written. This path covers the edits stored in the overlay, such as deal stages,
notes, budgets, market rents and arrears. Alert actions use their own state file, and lease-run
assumptions write to the overlay without a re-merge.

## Server requests

Sources: `server/index.ts`, `server/host-guard.ts`, `server/cors-policy.ts`, `server/access-authz.ts`,
`server/rate-limit.ts`, `server/ai/agent.ts`, `server/ai/warehouse-tools.ts`,
`server/ai/egress-guards.ts`, `functions/api/ai.ts`.

### Request boundary

```mermaid
flowchart TB
    REQ(["Request to<br/>/api/* or /sse"])
    ID["Add request id"]
    HOST{"Host, origin and<br/>client header valid?"}
    CORS["Localhost CORS<br/>on /api/*"]
    AUTH{"Access check<br/>passes or is off?"}
    LIMIT{"Within rate<br/>limits?"}
    ROUTE["Route handler"]
    R403["403 or 503"]
    R429["429"]

    REQ --> ID --> HOST
    HOST -->|"yes"| CORS --> AUTH
    HOST -->|"no"| R403
    AUTH -->|"yes"| LIMIT
    AUTH -->|"no"| R403
    LIMIT -->|"yes"| ROUTE
    LIMIT -->|"no"| R429

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
    class REQ actor
    class ID,CORS,ROUTE code
    class HOST,AUTH,LIMIT gate
    class R403,R429 stop
```
<!-- diagram-verified: 2026-12-22 -->

**Colour key:** purple trigger · blue code · green data · grey external · amber check · red blocked.
The key applies to every flowchart on this page.

The server binds to `127.0.0.1` only. The Access check is off unless `ACCESS_REQUIRE=1`, and only then
can it answer 503. Rate limits apply to three routes: `POST /api/ai` (which also has a concurrency
cap), `POST /api/actions/om-extract` and `GET /api/documents/search`.

### Ask agent

```mermaid
sequenceDiagram
    participant C as Browser
    participant A as runAgent()
    participant G as Roster scan
    participant M as Claude API
    participant T as Tools

    C->>A: POST /api/ai
    A->>G: Scan question and history
    loop Up to 8 turns
        A->>G: Check the outbound conversation
        A->>M: Messages and tool definitions
        M-->>A: Text or tool calls
        A-->>C: SSE text and tool events
        A->>T: Run requested tools
        T-->>A: Results
        A->>G: Scan each result
    end
    A-->>C: SSE done
```
<!-- diagram-verified: 2026-12-22 -->

Any scan hit, or a roster that cannot be read, stops the run before the next request leaves the
machine. With no API key the agent answers from a deterministic responder instead and makes no model
call. The tools read the snapshot. On the server they also read document search, macro data and the
finance warehouse (`server/ai/warehouse-tools.ts`, one read-only connection per call).

The mirror runs the same agent at the edge over the baked snapshot. It builds its scan from the
snapshot's own confidential flags, and refuses model calls when it has none to scan with.

## Spine B warehouse

Sources: `server/warehouse/` (ingest, `sub-routers.ts`, engines, `migrations/`), `server/edge/`,
`server/notion/capital-writeback.ts`, `scripts/import-*.ts`, `scripts/lease-market.ts`.

### Ingesting P&L files

```mermaid
flowchart TB
    RUN(["npm run<br/>warehouse:backfill"])
    PL[("Property<br/>P&L files")]
    DET["detect.ts<br/>property, period"]
    PRS["qb-excel.ts<br/>parse, validate"]
    RAW[("Raw copy,<br/>SHA-256 name")]
    MAP["mapping.ts<br/>account classes"]
    FOOT["Check signs and<br/>stated totals"]
    COM{"Meets commit<br/>rules?"}
    LED[("ledger_entries<br/>active rows")]
    REV["Pending review"]
    DQ[("data_quality_issues")]

    RUN --> DET
    PL --> DET --> PRS --> RAW
    RAW --> MAP --> FOOT --> COM
    COM -->|"yes"| LED
    COM -->|"no"| REV
    MAP -->|"findings"| DQ
    FOOT -->|"findings"| DQ
    COM -->|"findings"| DQ

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    class RUN actor
    class DET,PRS,MAP,FOOT code
    class PL,RAW,LED,DQ store
    class COM,REV gate
```
<!-- diagram-verified: 2026-12-22 -->

The parser reads QuickBooks, Yardi and AppFolio layouts. Mappings resolve in the order manual, seed,
learned. The commit rules are: at least one ledger row, a resolved property, detection confidence of at
least 0.85, no unmapped account, no undecidable sign, and no newer committed version of the same period. On a
re-derive, the detected property must also match the one stored on the batch.
A stated total that does not match is recorded as an issue but does not block the commit.

### Import batch lifecycle

```mermaid
stateDiagram-v2
    direction LR
    state "Pending review" as Pending
    [*] --> Pending: registered
    Pending --> Committed: rules met, or resolved and approved
    Pending --> Rejected: rejected by user
    Committed --> Superseded: newer version commits
```
<!-- diagram-verified: 2026-12-22 -->

Approval accepts low confidence only. Unmapped accounts and sign issues must be resolved first, and an
empty batch, an unresolved property or an older version can only be rejected.

Batches are never deleted; a re-derive replaces a batch's ledger and issue rows. A byte-identical file is reported as a duplicate and creates no new batch. When
the parser version changes, existing batches are re-derived in place; a committed batch keeps its
ledger rows if the new result no longer qualifies.

### Other writers

```mermaid
flowchart LR
    SNAP["Spine A refresh"]
    CRM["Notion, HubSpot<br/>pipelines"]
    COS[("CoStar export files")]
    REG[("Insurance, tax,<br/>condition files")]
    CTY["County sales<br/>in Notion"]
    EDGE[("Oxford Edge<br/>markets.json")]

    CAP["Capture functions"]
    SYNC["acq-*-sync.ts"]
    LMI["Lease-market<br/>ingest"]
    IMP["Import scripts"]
    REC["Recorded-sales<br/>import"]
    PULL["Edge pull queue"]

    HIST[("Occupancy, month,<br/>insurance, debt")]
    ACQ[("acq_* tables")]
    LM[("lm_* tables")]
    REGT[("Insurance, pca_*<br/>and tax tables")]
    RS[("recorded_sales")]
    EPL[("edge_pull_log")]

    SNAP --> CAP --> HIST
    CRM --> SYNC --> ACQ
    COS --> LMI --> LM
    REG --> IMP --> REGT
    CTY --> REC --> RS
    EDGE --> PULL --> EPL

    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
    class SNAP,CAP,SYNC,LMI,IMP,REC,PULL code
    class COS,REG,EDGE,HIST,ACQ,LM,REGT,RS,EPL store
    class CRM,CTY ext
```
<!-- diagram-verified: 2026-12-22 -->

Oxford Edge market data is read from its file on request and never copied into the warehouse; only the
user's pull requests are logged. `warehouse:backfill` rebuilds the ledger from the P&L files, not
these tables; `npm run backup` covers the whole database.

### Engines and capital allocation

```mermaid
flowchart TB
    LED[("Ledger")]
    DEBTT[("debt_positions")]
    ACQ[("acq_* tables")]
    CFG[("capital_config<br/>governors")]
    SNAP["Spine A snapshot"]
    FRED["FRED macro"]

    MET["Metrics, benchmarks<br/>and health scores"]
    DEBT["Debt scoring"]
    ACQE["Acquisition engine"]
    CAP["Capital allocation"]

    API["/api/warehouse/*"]
    CAL[("Calibration verdicts")]
    NOT["Notion Property<br/>Register"]

    LED --> MET --> CAP
    DEBTT --> DEBT --> CAP
    MET --> DEBT
    SNAP --> DEBT
    FRED --> DEBT
    ACQ --> ACQE --> CAP
    CFG --> DEBT
    CFG --> ACQE
    CFG --> CAP
    SNAP --> CAP
    FRED --> CAP
    CAP --> API
    CAP -->|"trusted verdicts"| CAL
    CAP -->|"on request"| NOT

    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
    class SNAP,MET,DEBT,ACQE,CAP,API code
    class LED,DEBTT,ACQ,CFG,CAL store
    class FRED,NOT ext
```
<!-- diagram-verified: 2026-12-22 -->

Capital allocation gives each scored investment property an action (hold, sell, refinance or improve), plus
at most one buy for the whole portfolio, for a pipeline candidate. No property is a sell before its first
full calendar year of ownership. Verdicts that rest on an unratified
constant are marked advisory. The acquisition engine also needs the ratified ruleset and the local
replacement-cost table. Without them its scoring routes return 503, the ranked list marks scores stale, and
no buy is issued. Stored candidate scores use the `capital_config` governors; the ad-hoc
`/acquisition/score` route uses built-in defaults.

| Area | Main inputs | Routes under `/api/warehouse` |
|---|---|---|
| Metrics, growth, drivers, anomalies, benchmarks, scores | `ledger_entries` | `/analytics/*` |
| Debt | `debt_positions`, ledger NOI, snapshot values, governors, FRED | `/debt/*` |
| Insurance | `property_insurance_policies` | `/insurance/analysis`, `/insurance/loss` |
| Tax | `property_tax_assessments`, `tax_appeals` | `/tax/*` |
| Property condition | `pca_*` tables | `/property-condition/report` |
| Capital | scores, debt, acquisitions, governors, snapshot, FRED | `/capital/*`, `/capital-allocation` |
| Acquisitions | `acq_*` tables, ruleset, replacement costs | `/acq/*`, `/acquisition/score` |
| Lease market and leasing | `lm_*` tables, snapshot leases | `/lease-market/*`, `/leasing/*` |
| Brain report and insights | verdict history, allocation results | `/brain/*`, `/insights` |
| Oxford Edge | `markets.json`, `edge_pull_log` | `/edge/*` |
| Property Financials | local dataset file, not the warehouse | `/property-financials/*` |

`Property.noi` in the snapshot and the ledger's NOI are independent figures.
`npm run reconcile:noi-crosscheck` compares them; it runs in the local gate only.

### Deal comps with recorded sales

```mermaid
flowchart TB
    USER(["User requests<br/>deal comps"])
    CONF{"Confidential<br/>deal?"}
    STOP["Refused"]
    WEB["Claude with<br/>web search"]
    RS[("recorded_sales<br/>and coverage")]
    MERGE["Merge recorded<br/>sales"]
    OV[("overlay.json<br/>raw facts")]
    SHOW["Client derives<br/>staleness"]

    USER --> CONF
    CONF -->|"yes"| STOP
    CONF -->|"no"| WEB --> MERGE
    RS --> MERGE
    MERGE --> OV --> SHOW

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
    class USER actor
    class MERGE,SHOW code
    class RS,OV store
    class WEB ext
    class CONF gate
    class STOP stop
```
<!-- diagram-verified: 2026-12-22 -->

Sources: `server/index.ts` (`/api/actions/deal-comps`), `server/ai/comps.ts`,
`server/warehouse/recorded-sales.ts`, `src/lib/recorded-coverage.ts`.

The saved set stores facts, not verdicts. Staleness (a coverage run older than 14 days) and the
18-month sales window are worked out each time the set is displayed, so a saved set ages correctly.
Recorded sales are display-only and never feed scoring. If the warehouse table is missing, web comps
are returned with a note.

## Mirror deploy and daily brief

Sources: `scripts/register-mirror-task.ps1`, `scripts/deploy-mirror.ps1`, `scripts/lib/`,
`scripts/bake-mirror.ts`, `scripts/bake-warehouse.ts`, `scripts/scan-mirror-dist.ts`, `server/brief/`.

The [README diagram](../../README.md#publishing-the-mirror) shows the whole run. The two diagrams here
open up its build step and its failure path.

### What build:mirror does

```mermaid
flowchart TB
    START(["npm run<br/>build:mirror"])
    PARSE["Clear old output,<br/>parse workbook"]
    CHECK{"Deals live and<br/>snapshot consistent?"}
    BRIEF["Daily brief and<br/>critical alerts"]
    RED{"Full mode, or<br/>redaction clean?"}
    OUT[("snapshot.json<br/>macro.json")]
    PIN{"Cost-table<br/>pin matches?"}
    BUILD["Typecheck and<br/>vite build"]
    SCAN{"Redacted only:<br/>dist scan clean?"}
    DIST[("dist/")]
    READY["Ready to<br/>deploy"]
    STOP["Refuse"]

    START --> PARSE --> CHECK
    CHECK -->|"yes"| BRIEF --> RED
    RED -->|"yes"| OUT
    RED -->|"no"| STOP
    CHECK -->|"no"| STOP
    OUT --> PIN
    PIN -->|"yes"| BUILD --> DIST --> SCAN
    PIN -->|"no"| STOP
    SCAN -->|"yes"| READY
    SCAN -->|"no"| STOP

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
    class START actor
    class PARSE,BRIEF,BUILD,READY code
    class OUT,DIST store
    class CHECK,RED,PIN,SCAN gate
    class STOP stop
```
<!-- diagram-verified: 2026-12-22 -->

- **Redacted mode** drops confidential deals and checks the snapshot against the roster. It refuses if a
  match remains in a field that cannot be dropped, or if the roster is unreadable. The final
  `dist/` scan runs in this mode only.
- **The cost-table pin** (`check:rct-pin`) confirms that the local replacement-cost table is the ratified one.
- **Full mode** needs `MIRROR_INCLUDE_CONFIDENTIAL=1` and a passed pre-deploy Access probe. A full
  request without the probe is refused, not downgraded.
- **The brief** runs only when `BRIEF_ENABLED=1`, which the scheduled script sets. It saves one
  daily digest per calendar day to `data/brief-latest.html` (emailed too only when `BRIEF_EMAIL_ENABLED=1`),
  emails each new critical alert through Outlook on the workstation, and records its health in `data/brief-health.json`.
- **`warehouse.json`** holds computed warehouse responses for the mirror. It is off on the hourly run and
  baked only with `BAKE_WAREHOUSE=1` (`deploy-mirror.ps1 -IncludeWarehouse`). Hourly full runs carry
  the last file forward while it is under 26 hours old; redacted runs always drop it.

### When the Access gate fails

```mermaid
flowchart TB
    PROBE{"Unauthenticated<br/>probe result"}
    OK["Redirected:<br/>continue"]
    INC["Fail the run<br/>and alert"]
    EXP["Content was served"]
    LATCH[("Gate latch opened")]
    MAIL["Critical alert"]
    CRIT["Fail the run,<br/>critical alert"]
    LOCK["Deploy the<br/>lockdown page"]
    MAIL2["Outcome alert"]
    NEXT["Later runs refuse<br/>until cleared"]

    PROBE -->|"302"| OK
    PROBE -->|"unclear"| INC
    PROBE -->|"function error"| CRIT
    PROBE -->|"exposed"| EXP
    EXP --> LATCH --> MAIL --> LOCK --> MAIL2
    LATCH --> NEXT

    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
    class OK,LOCK,MAIL,MAIL2 code
    class LATCH store
    class PROBE gate
    class INC,CRIT,EXP,NEXT stop
```
<!-- diagram-verified: 2026-12-22 -->

The lockdown page carries no data and no Functions. Before clearing the latch, a person must fix Access
and delete the failed deployment.

The probe covers the root page, every top-level JSON file and every Pages Function route. Before the bake
it checks the production URL. After the deploy it checks production and the new deployment's alias. After a
timeout it checks production, and the alias if Wrangler reported one. The deploy is limited to 10 minutes by default, inside the task's 30-minute
limit, so a stalled upload can still raise an alert. Repeats of the same ordinary failure alert only every
third time; Access failures always alert.

## CI and gates

Sources: `package.json`, `.github/workflows/`, `scripts/install-git-hooks.ts`,
`scripts/check-refute-required.ts`, `.claude/settings.json`, `.claude/hooks/README.md`.

The [README diagram](../../README.md#getting-a-change-to-main) shows the path from commit to `main`, and
the [gate table](../../README.md#quality-gates-and-ci) lists every step of `gate` and `gate:ci`.

### Local hooks

```mermaid
flowchart TB
    AG(["Agent tool call"])
    PTU["Claude Code<br/>tool guards"]
    CO["git commit"]
    CM["commit-msg:<br/>trailer check"]
    PU["git push"]
    SC["pre-push:<br/>confidential scan"]
    RF["pre-push:<br/>refute trailers"]
    NOI["pre-push: NOI<br/>(advisory)"]
    GH["GitHub"]
    BL["Blocked"]

    AG --> PTU
    PTU -->|"pass"| CO --> CM
    CM -->|"pass"| PU --> SC
    SC -->|"pass"| RF
    RF -->|"pass"| NOI --> GH
    PTU -->|"fail"| BL
    CM -->|"fail"| BL
    SC -->|"fail"| BL
    RF -->|"fail"| BL

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
    class AG actor
    class CO,PU,NOI code
    class GH ext
    class PTU,CM,SC,RF gate
    class BL stop
```
<!-- diagram-verified: 2026-12-22 -->

People start at `git commit`; the first check applies to Claude Code sessions only, where
it also covers `git push`. It is a convenience; the git hooks and CI are the enforcement. The confidentiality
scan blocks when it cannot run. The refute check blocks financial-decision commits without a trailer,
but defers to CI when it cannot reach a verdict, because CI repeats it in strict mode.

### Refute attestation on a pull request

```mermaid
flowchart TB
    PR(["Pull request"])
    LIST["Each commit,<br/>base to head"]
    FIN{"Financial<br/>source touched?"}
    TR{"Refute trailer<br/>on it?"}
    PASS["Commit passes"]
    FAIL["Job fails"]

    PR --> LIST --> FIN
    FIN -->|"no"| PASS
    FIN -->|"yes"| TR
    TR -->|"yes"| PASS
    TR -->|"no"| FAIL

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
    class PR actor
    class LIST,PASS code
    class FIN,TR gate
    class FAIL stop
```
<!-- diagram-verified: 2026-12-22 -->

The accepted trailers are `Refute-Reviewed:` and `Refute-Skip:`. The check is per commit: one commit's trailer never covers another. Nothing repeats it on `main`, so a
squash message must carry every distinct trailer from the branch.

### What runs by itself

| Check | Runs | Blocks a merge |
|---|---|---|
| `gate:ci` (`ci.yml`, job `gate`) | Every pull request and push to `main` | Yes |
| `check:refute --strict` (`ci.yml`, job `refute-required`) | Every pull request | Yes |
| `test:e2e` (`e2e.yml`) | Every pull request and push to `main` | No |
| `test:shuffle` (`order-fragility.yml`) | Mondays 09:00 UTC | No |
| Full `gate` (`full-gate-selfhosted.yml`) | Manual start only | No |
| `test:coverage` | By hand only | No |

A push to a branch with no pull request starts no workflow.
