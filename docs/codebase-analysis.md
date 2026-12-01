# Current codebase analysis

## Scope and baseline

Reviewed source commit: `dddc7c85c0b53a69fbc116c278f4d879b2510730`.

This is a repository-wide architecture and risk review of the API, database model and migrations, agent runtime, web desks, shared packages, deployment scripts, and CI/release workflows. It is not an exhaustive line-by-line audit or proof of production readiness. The repository contains 483 tracked files, including 351 TypeScript/TSX/JavaScript-module/shell files. Generated code was inspected as a contract boundary, not reviewed as handwritten application logic.

The historical `docs/codebase-review.md` is explicitly a historical snapshot. Many of its findings have been remediated; copying its findings or test counts into a current assessment would be misleading.

The review itself did not change application source; subsequent fixes are tracked below. Synthetic runtime probes used fake records and injected clients; they did not query or mutate the development database. No live SMTP, IMAP, IdP, bank, or QuickBooks operation was performed. Legal/tax compliance and external service behavior were not independently certified.

## Follow-up remediation

The findings and baseline verification below describe the reviewed source commit, not the latest remediation state.

Local verification follow-up:

- The API suites now run on the local SQLite file, so the whole suite is
  verifiable on a workstation with no database server (`pnpm test:sqlite`).
  The database-blocked unit lane (318 tests) and the integration lane (351
  cases, 6 skipped) pass there. The probes that only PostgreSQL can produce -
  a row lock that blocks, a reader that must not see an uncommitted row, two
  overlapping requests - are skipped with a stated reason instead of reported
  as failures. CI still gates the suites on PostgreSQL.
- Two application bugs surfaced that way, both invisible on PostgreSQL:
  - **The agent pipeline read through the shared connection inside its own
    transaction.** `AgentService.classifyAndRegister` read the intake preview
    through the default client while the caller's transaction was open. The
    SQLite driver adapter serialises every statement on a connection behind
    the open transaction, so the read waited for the transaction it belonged
    to and the pipeline timed out. The preview is now read through the
    caller's transaction, which also keeps the read inside the atomic unit.
  - **The automation lease held a transaction around the work it guards.**
    The guarded drain read its admission counters from the shared connection
    while the lease transaction was open, with the same result. On SQLite the
    guarded work now runs without a lease transaction; PostgreSQL keeps the
    advisory lock, which is the real cross-replica guard.
- The local SQLite environment now keeps the database-enforced append-only
  audit trail. `prisma db push` carries no triggers, so the guard from the
  PostgreSQL migration is applied to the file by the local setup
  (`packages/db/prisma/sqlite/audit-append-only.sql`). The maintenance probes
  open the guard the way the session variable opens it on PostgreSQL.
- The database-blocked unit specs now belong to the unit lane alone. The
  integration lane does not run them against a real client, so they keep their
  fail-closed database mock.
- A shared test helper reads JSON payload fields after the read on SQLite, so
  the suite asserts the same thing on both engines instead of branching at
  every call site.
- Both fixes carry a regression: a unit test pins the agent pipeline to the
  caller's transaction (`apps/api/test/unit/agent-transaction-scope.spec.ts`),
  and a database-backed test pins the lease to a guarded work that reads
  through the shared connection
  (`apps/api/test/automation-lease.spec.ts`). Reverting either fix fails the
  suite on SQLite.
- Budget commitments can now be audited without changing any write path.
  `budget.reconciliation` derives the expected committed and spent totals from
  the POs linked through requisitions and their paid invoices, and returns the
  signed drift against the stored counters plus a per-PO breakdown. The
  finance desk renders it from Master data → Budgets → Reconcile. This does
  not repair drift or implement partial-payment accounting; it makes the
  existing accounting gap visible so a correction can be decided
  deliberately. See `docs/financial-corrections.md`.

**Follow-up (per-PO settlement ledger):** the accounting gap noted below is
now closed on the write path. Each PO stores a frozen `committedMinor` and an
accumulating `settledMinor`; settlement releases at most the PO's own
remaining commitment, cancellation releases `committed − settled` (failing
closed on a negative), and `budget.reconciliation` compares budget counters
against the PO columns and the paid invoices in three layers, flagging
over-settlement. The migration backfills PO columns without touching budget
counters, so historical drift stays visible for deliberate operator repair.

These changes do not weaken the PostgreSQL contract: the row locks, the
advisory locks, the cross-replica lease and the append-only trigger are
unchanged there. The local SQLite run still cannot prove the PostgreSQL-only
behaviour, and CI remains the gate.

Completed in `942abf2fe2dc09b0dfe5dfa8b9c07bce4d72601b`:

- **Finding 1:** narrowed the audit page cursor explicitly. Full workspace typecheck now passes all nine tasks.
- **Finding 2:** shared agent projection now covers intake lists, detail, and all six mutation responses. Projection runs after idempotency so older cached raw outcomes cannot bypass it. Human payloads and persisted evidence remain unchanged.
- **Related audit bypass:** agent audit lists now return metadata with null `before`/`after` snapshots, preventing those reads from exposing raw intake or protected finance payloads. Authorized humans retain full snapshots.
- Added a database-blocked unit lane, enabled it in CI/release validation, and documented its isolation from the guarded integration suite.

Follow-up validation: 46 API unit tests across four files; 70 agent tests; seven tax tests; eight environment tests; full workspace typecheck; lint/format; new regression-file TypeScript checks; release/operations self-tests; and diff checks all passed. Seven new real-HTTP regression cases were added, but execution was blocked by the unchanged disposable-database guard. PostgreSQL integration/concurrency, browser E2E, production builds, and live-provider validation remain pending.

Financial correction follow-up:

- **Findings 3–4:** cancellation now refuses paid invoices/paid lines, live payment reservations, and recorded receipts. Supported cancellations invalidate stale matched invoices and release the unpaid PO's exact commitment from its authoritative budget link; inconsistent balances/links/currencies fail closed instead of being floored to zero. New planning also rechecks linked PO lifecycle, including stale legacy matches.
- **Finding 5:** a shared correction guard now locks all PO invoices before checking payment state. Planning uses the same ID ordering. Receipt correction also refuses paid obligations.
- Added 32 financial unit regressions (78 API unit tests total across six files) and nine PostgreSQL rollback/race cases. The PostgreSQL cases are typechecked but not executed locally; the unchanged database guard still blocks them, and Docker remains unavailable.

These source-level fixes do not establish production readiness. Per-PO settlement accounting, tolerance/partial-payment behavior, historical inconsistencies, and return/refund workflows remain open. See `docs/financial-corrections.md` for the supported correction contract.

Outbound dispatch follow-up:

- **Finding 6 (partial):** registered a bounded dispatcher for safely unsent
  auto queued and durably approved rows, using the same exclusive delivery claim
  as interactive releases. Prior dispatch history and ambiguous states are
  never automatically replayed.
- Delivery claims now validate canonical content integrity and current vendor
  blacklist/contact authorization before external transport.
- Operational gauges/probe now detect aged staged/sending messages and
  abandoned unresolved QBO claims even without a recorded failure. Authorized
  message lists accept the `sending` filter.
- Added 35 database-blocked regressions (116 API unit tests total) and 12 guarded
  PostgreSQL cases. The PostgreSQL cases are typechecked; local execution remains
  blocked by the disposable-database contract. CI provides the isolated runtime.
- Stale-sending operator resolution remains open; no unsafe manual reset or
  automatic retry was introduced. See [dispatch recovery](message-dispatch-recovery.md).

The earlier financial/HTTP validation limitation was removed **in CI** at
`80912129f68a8ce19bd3f1cd90206867fd7fb6b6`: 383 API tests, 20 browser tests,
and the production image/backup/restore smoke passed in run
[36851448070](https://github.com/leodyversemilla07/aipms/actions/runs/36851448070).
This does not imply local database availability or live-provider correctness.

Automatic message follow-up:

- **Finding 7:** automatic template identifiers are now restricted data tokens,
  resolved against canonical catalog/PO/receipt/invoice records. Delivery
  acknowledgements derive quantities and units from recorded receipts; invoice
  acknowledgement no longer falsely claims matching or payment state.
- Strict parameter schemas reject caller prose and extra fields. Free-form
  content continues to require review.
- New rows retain versioned source references, and the shared delivery claim
  rechecks exact canonical content before provider contact. Legacy automatic
  rows without provenance fail closed; metadata is not backfilled.
- Local validation passed 499 API tests on a newly provisioned disposable
  `*_test` database, including the real HTTP and PostgreSQL regressions; the
  owned test container/anonymous volume was then removed. The separate unit
  lane passed 173 tests, agent tests passed 71, and typecheck/lint/supporting
  environment/tax/demo/release/operations checks passed. No development/demo
  database was selected for integration tests and no live provider was contacted.
- See [automatic messaging](automatic-messaging.md) for the compatibility change,
  rollout/legacy handling, verification scope, and claim-boundary limitations.

Policy consistency follow-up:

- **Finding 9:** one resolver now selects the highest enabled revision within
  the applicable exact cost-center scope, then global scope. Requisitions,
  event wakes, sourcing, and tax configuration no longer use different
  unordered/edit-time precedence. Ambiguous enabled legacy heads fail closed.
- New publication uses a per-kind transaction lock and monotonic allocation;
  supersession validates kind/scope/current head, enabled replacements retire
  same-scope predecessors, and audit/idempotency record the retirement.
- Operational schemas validate authoring and selected legacy configuration;
  configured missing preferred vendors no longer silently fall back. Decisions,
  sourcing results/events, and configured tax computations retain revision traces.
- Seeding preserves any existing threshold history, including disabled rules.
  The migration adds an index without renumbering or erasing legacy versions.
- Local validation passed 549 API tests on a newly provisioned disposable
  `*_test` database, including parallel publication, rollback, audit replay,
  and workflow-consistency regressions. The separate database-blocked lane
  passed 211 tests. All nine workspace typechecks, targeted test typechecks,
  lint, Prisma validation, and supporting agent/env/tax/demo/release/operations
  checks passed; the owned disposable container/volume was removed afterward.
- See [policy resolution](policy-resolution.md) for compatibility, verification,
  rollout and decision-time—not continuous workflow locking—limitations.

Agent admission follow-up:

- **Finding 10:** one service now gates tRPC mutations and authorized REST,
  scheduler, event-wake and IMAP commands. Persistent atomic counters are shared
  across API instances; in-flight root slots are shared across paths within one
  API process, not across replicas.
- Batches bill the envelope plus each attempted document, return explicit
  deferral metadata, leave unattempted work pending and do not mark partial runs
  succeeded. Nested adapters reuse admission without trusting source flags.
- Verified REST scopes/run IDs and signed tRPC run IDs reach command auditing;
  built-in automation uses one configured principal instead of separate aliases.
- **Finding 11 (partial):** Compose now forwards scopes/rate/concurrency,
  preserving explicitly empty deny-all scope sets. Signing-key mounts remain
  a separate deployment task.
- Local validation passed 591 API tests on fresh owned disposable PostgreSQL,
  243 database-blocked tests, 73 agent tests, workspace/targeted typechecks,
  lint and supporting env/tax/demo/release/operations/Prisma checks.
- See [agent admission](agent-quotas.md) for accounting, rollout and the
  process-local concurrency / existing event-retry limitations.

Verified vendor contact enrollment follow-up:

- **Finding 12:** implemented an auditable contact channel enrollment and revocation workflow in `VendorService` and `VendorRouter` (`vendor.verifyContact`, `vendor.revokeContact`), restricted to human procurement/finance roles and ungrantable to agents.
- Normalizes email addresses, enforces evidence metadata (min 5 characters) with verifier and timestamp tracking on `contactChannels.entries`, deduplicates entries, and preserves `contactChannels.verifiedEmails` compatibility with outbound messaging and IMAP intake.
- Enforces change invalidation: blacklisting a vendor automatically clears all existing verified contact channels, and contact verification is blocked for blacklisted vendors.
- Added Next.js web cockpit management controls in `VendorsPanel` for adding, viewing, and revoking verified contacts.
- Unit test suite `apps/api/test/unit/vendor-contact.spec.ts` covers email normalization, evidence validation, role authorization, agent rejection, revocation, and blacklisting invalidation without database dependencies (15 test files / 255 tests passed in the unit lane).

Exception queue bounding follow-up:

- `approval.pendingList` and `requisition.exceptionQueue` accept the shared
  `listInput` and return count-backed `ListResult` sections with stable
  `[{ createdAt: 'asc' }, { id: 'asc' }]` ordering, removing the last unbounded
  exception read (previously capped at 100 submissions with no count, and a
  fully unbounded queue on the agent-reachable surface).
- Cockpit and approval-queue badges now show the full pending total instead of
  a capped row count; test call sites read `rows` from the new shape.
- `policy.list` accepts the shared `listInput` (plus `kind`/`enabled` filters)
  and returns a count-backed `ListResult` with stable
  `[{ kind: 'asc' }, ...POLICY_ORDER]` ordering; the policy master desk shows
  the real history total instead of a capped page. The agent-reachable surface
  no longer returns full revision history in one read.
- Remaining broad reads audited against their query shapes: `analytics.runTrace`
  is naturally bounded by per-run quota limits and selects summary columns
  only; BIR certificates are period-scoped aggregation (Form 1601-E) or
  period+vendor scoped (Form 2307); IMAP intake re-reads vendor master each
  cycle by design (single-tenant, three-field select, documented). No further
  bounding needed today; revisit if multi-tenant scales arrive.
- Hot-path indexes added (`20261018000000_hot_path_indexes`): PO-by-requisition
  lookups (issue serialization, wake recovery) previously full-scanned
  `purchaseOrder(requisitionId)`; BIR period-range and newest-first reads
  full-scanned `invoice(receivedAt)` and `intakeDocument(receivedAt)`.
- DI bootstrap check added (`pnpm --filter api di:check`, CI step "API module
  DI bootstrap check"): compiles the full AppModule dependency graph without a
  database so unresolvable-provider boot failures fail locally and in CI before
  the test lanes, instead of surfacing only in E2E/demo/smoke jobs.

## Executive assessment

**The architecture is worth preserving, but the current revision is not ready for production financial operations.** At the reviewed baseline, release blockers included a reproducible workspace typecheck failure, an agent data-projection bypass, and cancellation paths that are not coordinated with invoice eligibility and budget settlement. Additional risks concentrate around concurrency, dispatch recovery, and effective configuration.

The system is substantially stronger than the earlier review suggests:

- Human procedures have a centralized, default-deny role matrix.
- Ordinary requesters are restricted to their own requisitions.
- Agents have a separate default-deny capability map and five-minute signed bearers.
- Router authentication invokes quota enforcement after identity resolution.
- HTTP email signup and raw SSO/SCIM administration are disabled.
- Atomic idempotency commits domain writes, audit records, and result storage together.
- PO issuance, receipt allocation, invoice allocation, and payment reconciliation use transaction locks or conditional transitions.
- Beneficiary changes require two different finance principals, and payment runs freeze verified beneficiary snapshots.
- Message delivery and QBO posting claim durable state before contacting the provider.
- Tax line outputs are now per-line rather than cumulative.
- ERP manifests are stored as immutable artifacts for subsequent reads.
- Audit rows have append-only database protection and a hash chain.
- Restore validation, image digest pinning, signed image publication, and release evidence checks exist.

These are good foundations, not substitutes for validating the remaining cross-domain invariants.

## Architecture

| Area | Current structure | Assessment |
| --- | --- | --- |
| API | NestJS feature modules, nestjs-trpc routers, Zod inputs, domain services | Clear boundaries, but correctness spans multiple modules and cannot be established by router checks alone. |
| Web | Next.js App Router, React, TanStack Query/tRPC, shared shadcn/Base UI components | Shared shell and sign-out cache clearing are improvements. Several desks still expose only a capped first page. |
| Agent | Eve runtime plus deterministic API extraction, scheduler, and event wakes | These are distinct execution paths. Capability checks are shared more consistently than quotas, identities, policy selection, or run attribution. |
| Data | PostgreSQL, Prisma, explicit migrations, integer minor units | Useful locks and snapshots. Important cross-domain references remain plain strings without foreign keys. |
| Finance | Deterministic tax, PO/receipt/invoice matching, maker/checker payment runs, hand-off artifacts, ERP journal export | Strong local guards; cancellation and settlement accounting still need coordinated invariants. The application produces bank hand-off files, not a live bank execution integration. |
| Integrations | SMTP, IMAP, OIDC/SAML/SCIM, QBO OAuth and journal posting | Good seams and defensive defaults. Crash recovery and real-provider validation remain essential. |
| Operations | Docker Compose, three image targets, CI integration/E2E jobs, monitoring/release/backup scripts | More mature than a prototype, but effective container configuration and fail-closed restore behavior need attention. |

## Executed verification (review baseline)

| Check | Result |
| --- | --- |
| `pnpm check` | Passed; 382 files checked. |
| `pnpm typecheck` | **Failed** in `web#typecheck`: `apps/api/src/shared/audit/audit.service.ts(205,17): TS2532`, object possibly undefined. Eight other tasks succeeded. |
| `pnpm --filter agent test` | Passed: 70 tests, eight files. |
| `pnpm --filter tax test` | Passed: seven tests. |
| `pnpm --filter @workspace/env test` | Passed: eight tests. |
| `pnpm release:gate:test` | Passed. |
| `pnpm operations:check:test` | Passed. |
| Synthetic audit pagination probe | A valid 501-entry chain passed in two queries; tampering with entry 501 was detected. |
| Synthetic intake-list probe | Raw sensitive fields and attachment bodies were returned unchanged. |
| Synthetic PO-cancellation probe | Cancelling a fully paid PO removed another PO's remaining budget commitment. |
| Synthetic messaging-submit probe | Binding prose in an RFQ `sku` passed validation and produced an `auto` message. |
| Docker | Daemon unavailable. |
| PostgreSQL integration/API/E2E tests | Not run in this review; a disposable database was not available. |
| Production builds, dependency audit, and real-provider validation | Not run. |
| Deployment-preflight shell regressions | Not validated locally: Windows file-mode reporting prevents the POSIX permission checks from passing. Those security checks were not weakened. |

A previous API-only typecheck passing does not contradict the workspace failure: the web configuration enables `noUncheckedIndexedAccess` and follows the generated router's service types into API source.

## Priority findings

### 1. High — current workspace typecheck is broken

**Follow-up status:** resolved in `942abf2`; all nine workspace typecheck tasks pass.

Reference: `apps/api/src/shared/audit/audit.service.ts:205`.

The new keyset verifier assigns `lastSeq = entries[entries.length - 1].seq`. The web compiler treats the indexed element as possibly undefined even after the length check. This was reproduced by the repository's actual `pnpm typecheck` command. It is a regression in the recent audit pagination change, not a pre-existing environment warning.

**Action:** Narrow the last element explicitly and run the full workspace typecheck, not only `api` or `agent` checks. Align compiler strictness across packages or add a contract-consumer check to the local validation checklist.

### 2. High — agent-safe intake redaction can be bypassed through list reads

**Follow-up status:** resolved in `942abf2` for intake list/detail/mutation responses, including cached outcomes. Related raw audit snapshots are also withheld from agents. Real-HTTP integration coverage is added but still awaits a disposable database.

References: `apps/api/src/intake/intake.router.ts:79`, `:84`; `apps/api/src/intake/intake.service.ts:145`; `apps/api/src/trpc/agent-capabilities.ts` (`intake.list`).

`intake.detail` branches on `actorKind` and redacts raw/classified values for agents. `intake.list` returns the service's full rows without an actor-aware projection; the underlying query has no restrictive select. Agents with the default `intake.read` capability can therefore obtain raw attachments, payment fields, and other data that the detail endpoint intentionally withholds.

The shipped list tool currently formats only identifiers/statuses, so this is not proof that its standard output uploads those fields to a model. It is still an API authorization/projection bypass: the machine caller receives the full raw response and can call the endpoint directly.

**Action:** Enforce a shared agent-safe DTO on all intake reads and mutation responses, not only detail. Prefer list metadata over fetching raw payloads. Add HTTP-boundary tests for list/detail and replayed idempotent results.

### 3. High — PO cancellation leaves matched invoices and live payment runs eligible

**Follow-up status:** supported cancellation now refuses live payment claims/paid obligations and recorded receipts, and invalidates stale matched invoices atomically. New planning rejects missing/non-live linked POs even with a stale match. PostgreSQL rollback/race validation and reconciliation of older inconsistent runs remain pending.

References: `apps/api/src/approval/approval.service.ts:126–175`; `apps/api/src/payment-run/payment-run.service.ts:110–122`, `:224–278`; `apps/api/src/receipt/receipt.service.ts:235–253`.

The PO-cancellation approval changes the PO status and releases its budget, but does not reevaluate matched invoices or check live payment claims. Payment-run creation trusts stored invoice status, and approval/execution only check run lifecycle. Thus an invoice previously matched to a now-cancelled PO can remain payable. A pre-existing draft/approved run is not invalidated either.

Receipt cancellation already has a dependent-invoice/payment-claim check; PO cancellation needs the same cross-domain discipline.

**Action:** Define cancellation rules for received, invoiced, reserved, executed, and paid orders. Block incompatible cancellation, or atomically compensate invoice eligibility and reservations under a consistent lock order. Revalidate eligibility before financial approval/execution as appropriate.

### 4. High — cancelling a paid PO can release unrelated budget commitments

**Follow-up status:** the paid-order over-release path is blocked, and unpaid cancellation uses an exact decrement with fail-closed budget-link, currency, and balance checks. The per-PO commitment/settlement ledger is now implemented (see the follow-up note near the top of this document and `docs/financial-corrections.md`): each PO freezes `committedMinor` at issue, accumulates `settledMinor` on settlement, cancellation releases only `committed − settled` (failing closed on a negative instead of flooring at zero), and settlement caps its budget release at the PO's own remaining commitment so a sibling PO's commitment survives a tolerance over-bill. Broader partial-payment/refund accounting remains out of scope.

References: `apps/api/src/payment-run/payment-run.service.ts:431–474`; `apps/api/src/approval/approval.service.ts:160`, `:268–289`.

Payment settlement subtracts the invoice's base amount from `committedMinor` and increments `spentMinor`. Later PO cancellation subtracts the entire PO total from the same shared committed balance, without tracking the PO's remaining commitment.

Synthetic reproduction using the real cancellation service:

- PO A total/base spend: 100,000 minor units, already paid.
- Shared budget: `spentMinor=100000`, `committedMinor=60000` belonging to PO B.
- Cancel PO A: the result is `committedMinor=0`.

The floor at zero hides the over-release; it does not preserve the other order's commitment.

**Action:** Introduce per-PO commitment accounting or a reservation/settlement ledger. Release only the unconsumed commitment, and forbid or explicitly compensate cancellation of paid/executed obligations. Add paid-PO-plus-other-PO tests.

### 5. High — receipt cancellation and payment planning do not share a serialization boundary

**Follow-up status:** correction now locks all PO invoices before payment checks and holds them through reevaluation. Planning locks overlapping invoice IDs in the same order. Synthetic ordering tests pass; deterministic PostgreSQL race cases are added but remain unexecuted locally.

References: `apps/api/src/receipt/receipt.service.ts:246–253`; `apps/api/src/invoice/invoice.service.ts:497–560`; `apps/api/src/payment-run/payment-run.service.ts:99–167`.

Payment planning locks invoices before checking their status and inserting claims. Receipt cancellation locks the PO, reads matched invoices, checks for claims, and only later updates invoice rows. It does not lock those invoices before the claim check.

A possible interleaving under read-committed isolation:

1. Planner holds an invoice lock and sees `matched`.
2. Cancellation sees no committed payment claim.
3. Cancellation reaches its invoice update and waits for the planner's lock.
4. Planner commits a run/claim.
5. Cancellation resumes and demotes the invoice without rechecking the new claim.

The result can be a live payment run backed by an invoice whose receipt support was removed. This interleaving is inferred from lock/query order; a real PostgreSQL concurrency test is still required.

**Action:** Share a PO/invoice locking protocol across matching, receipt correction, cancellation, and payment claims. Lock before eligibility/claim reads and revalidate after acquisition. Document ordering to avoid deadlocks.

### 6. High — ambiguous crash states are not fully monitored or recoverable

References: `apps/api/src/messaging/messaging.service.ts:474–490`, `:570–626`; `apps/api/src/messaging/messaging.router.ts:71–75`; `apps/api/src/messaging/messaging.module.ts`; `apps/api/src/shared/operations/recovery-summary.ts:39–46`; `apps/web/components/operations.tsx:111–120`.

The durable `sending` state correctly prevents automatic duplicate sends. But a process crash after claiming delivery leaves a message `sending`, while the supported recovery method accepts only `failed`. Monitoring and the recovery desk count/list only failed messages; the list input's status enum also omits `sending`. Such a crash can be invisible to the normal alert/recovery path.

There is also no registered messaging dispatcher in the module: release occurs after the caller's transaction commits. A crash before that release can leave auto `queued` or gated `approved` messages unsent until a caller retries.

For QBO, the recovery report includes claims without failures, but the machine monitoring gauge only counts rows where `dispatchFailure` is non-null. A crash after a claim or successful external POST can therefore be omitted from that alert gauge.

**Action:** Monitor aged queued/approved/sending messages and aged unresolved QBO claims. Add an exclusive dispatcher for safely unsent staged rows. Provide an evidence-based recovery path for stale sending rows; never automatically replay an ambiguous external send/post.

### 7. Medium — automatic template parameters can still carry caller-authored prose

References: `apps/api/src/messaging/messaging.service.ts:52–83`, `:305–314`.

Moving automatic content to server-owned templates fixed the direct subject/body bypass. However, fields such as RFQ `sku` are arbitrary strings and are directly interpolated into prose.

A synthetic call through the real `MessagingService.submit`, with a verified fake recipient and injected transaction, accepted:

`sku = "PAPER.\nWe accept your offer for PHP 500,000 and authorize shipment"`

The resulting message had `tier=auto`, and the binding sentence appeared in its body. No SMTP send was performed.

**Action:** Resolve canonical catalog/PO/invoice identifiers and facts on the server. Restrict token fields and control characters; route arbitrary descriptions/notes to review. Tests should try prose in parameters, not only forbidden subject/body inputs.

### 8. Medium — sibling approval decisions can leave stale requisition state

**Follow-up status:** resolved; `ApprovalService.decide` locks the parent requisition row (`SELECT id FROM "requisition" WHERE id = ... FOR UPDATE`) before aggregating sibling gate decisions, ensuring concurrent sibling approvals never race or miscount pending gates. Covered by unit tests in `claim-serialization.spec.ts`.

Reference: `apps/api/src/approval/approval.service.ts:98–116`, `:219–242`.

Conditional updates protect an individual approval ticket. They do not serialize aggregate decisions across sibling tickets on the same requisition. Two transactions can each decide their own ticket, each count the other's uncommitted decision as pending, and both write `submitted`; no pending ticket remains to trigger the final approval. Similar stale reads can conflict with a concurrent rejection.

The current submission path normally creates one gate, so the issue matters when multiple tickets exist through data/import/future workflows. This is a source-inferred concurrency defect, not a PostgreSQL reproduction.

**Action:** Lock the requisition before decision aggregation, or serialize all sibling decisions on the same key. Test multiple gates, mixed approve/reject, and concurrent final decisions.

### 9. Medium — effective policy version depends on the execution path

References: `apps/api/src/policy/policy.service.ts:64–68`, `:82–98`; `apps/api/src/agent/agent-wake.service.ts:84–86`, `:133–135`.

Interactive submission selects the highest enabled policy version. Event-wake automation uses unordered `findFirst` for threshold and preferred-vendor policies. Creating a replacement does not disable the prior policy, so automation can use an older threshold or vendor configuration. Policy creation also permits duplicate version numbers and cross-kind supersedes references.

**Action:** Use one policy resolver with explicit scope/precedence and deterministic ordering. Validate kind-specific configuration and same-kind supersession. Serialize version assignment or enforce appropriate unique constraints. Test old permissive/new restrictive policies through both interactive and wake paths.

### 10. Medium — quota protection is not shared by all agent execution paths

References: `apps/api/src/trpc/middlewares/auth.middleware.ts`; `apps/api/src/trpc/middlewares/agent-quota.middleware.ts`; `apps/api/src/agent/agent-command.service.ts:239–251`; `apps/api/src/agent/agent.controller.ts:68–83`.

The tRPC path correctly enforces quotas after authentication. The shared command service checks capabilities but does not invoke quota enforcement. REST batch, scheduler, and event wakes can therefore execute mutations outside the same per-principal rate/concurrency budget. A REST batch may process up to 100 documents without tRPC mutation accounting.

The REST guard does check `invoice.ingest`; this finding is about quota parity, not a demonstrated scope escalation. The controller also does not forward token scopes/runId to the command actor, weakening consistency and attribution.

**Action:** Centralize quota acquisition around authorized commands, with explicit rules for human/manual operations and per-document work. Propagate bearer identity, scopes, and run attribution. Define and test the deployment's multi-replica concurrency contract.

### 11. Medium — Compose ignores some documented security configuration

References: `docker-compose.yml:41–94`; `README.md` environment-variable table; `.env.example:187–188`; `apps/api/src/trpc/agent-capabilities.ts`.

The API container environment does not forward `AIPMS_AGENT_SCOPES`, `AIPMS_AGENT_RATE_LIMIT`, or `AIPMS_AGENT_CONCURRENCY`. Values placed in the root `.env` are not automatically injected into a container unless Compose maps them. The image does not copy the root `.env`.

An operator using the documented scope override can therefore retain default grants in the standard deployment. PO signing variables and key mounts similarly require an explicit deployment override rather than just the example environment values.

**Action:** Map supported configuration into the correct container and document required mounts. Validate effective configuration in the running image, especially empty scope sets and low quota settings. Test host-file configuration versus actual container values.

### 12. Medium — verified vendor contact enrollment is missing

**Follow-up status:** resolved; auditable verification/revocation workflow added to API, tRPC router, web cockpit, and unit/integration test suites.

References: `apps/api/src/vendor/vendor.router.ts:40–60`; `apps/api/src/vendor/vendor.service.ts:178–218`; `apps/api/src/messaging/messaging.service.ts:279–292`.

Outbound messaging requires `contactChannels.verifiedEmails`, but normal vendor create/update inputs and the master-data workflow do not provide a verification/enrollment operation. A newly created production vendor cannot use the advertised controlled messaging path without out-of-band database changes or an external setup mechanism.

**Action:** Implement an auditable verified-contact workflow with clear authority, verification evidence, normalization, and change invalidation. Add a create-vendor-to-message end-to-end scenario that does not seed verified contacts directly in the database.

## Additional improvements and limitations

### Finance and data integrity

- Partial and milestone invoicing is supported across the three-way matching engine: invoices can opt in via `allowPartial: true` or automatically inherit partial matching from PO terms (`billingType: 'milestone' | 'partial'`). Sequential multi-stage invoices match against unallocated PO and receipt capacity (`poRemainingMinor`, `remainingReceived`), over-billings are rejected as `amount_mismatch`, shortfall receipts park as `receipt_shortfall` / `awaiting_receipt`, and rematches/demotions preserve partial state. Wired into `InvoiceRouter`, `invoicePayloadSchema`, and `InvoiceRegister` desk with full unit test coverage in `partial-invoice.spec.ts`.
- Quote `validUntil` is enforced across comparison, award, and PO issue: expired quotes are flagged and excluded from automated recommendation in `sourcing.compare`, rejected at commercial `sourcing.award`, and blocked from PO issuance in `purchaseOrder.issue` with full frontend badge/disable guards and agent tool reflection.
- Invoice/vendor, invoice/PO, payment-line/invoice, receipt/PO, approval/PO/vendor, and PO/requisition references are largely plain strings. Add foreign keys and deliberate deletion policies where historical preservation permits them.
- Repeated export creation serves existing frozen artifacts directly (`existing.manifestJson`), preventing vendor renames after payment execution from falsely causing conflict exceptions on idempotent replays. Legacy rows gracefully fall back to re-derivation.
- QBO acknowledgement and push claim operations serialize under the same advisory lock (`pg_advisory_xact_lock(hashtext('qbo-push:...'))`) and row-level lock (`SELECT ... FOR UPDATE`), and `updateMany` enforces `dispatchClaimId: row.dispatchClaimId` in its CAS predicate, preventing concurrent QBO push claims from racing manual acknowledgements.
- Tax policy authoring validates `taxRule` config via strict Zod schemas in `PolicyConfig`, and `normalizeTaxPolicy` enforces bounded integer basis points `[0, 10000]` on both VAT and every EWT class, preventing fractional or out-of-bounds rates from entering invoice computations.
- BIR reports group invoice tax by receipt date without filtering lifecycle status. Whether that is the correct statutory recognition basis requires finance/legal review; this review does not assert a legal rule.

### Agent runtime and privacy

- The offline provider gate is a hostname/configuration check, not a network firewall or proof of no retention. Default Compose networking does not itself enforce zero egress. Treat network isolation, DNS, model-server logs, and runtime traces as deployment evidence.
- HTTP calls from the Eve client and QBO client enforce explicit deadlines (`AbortSignal.timeout`) and controlled retries. Idempotent GET queries (`listAccounts`, `trpcQuery`) retry transient network errors, timeouts, and 429/5xx status codes with exponential backoff and jitter. Non-idempotent mutating POST requests (`createJournalEntry`, Intuit OAuth token exchanges, `trpcMutate`, `run_agent_batch`) strictly respect ambiguous outcomes: automatic replays are refused on network errors or timeouts (`AmbiguousPostOutcomeError`) to eliminate duplicate external mutations (double-posting journal entries, duplicate PO issuances, or duplicate token grants). Covered by 9 database-blocked unit tests in `apps/api/test/unit/qbo-deadlines.spec.ts` and 8 unit tests in `apps/agent/test/http-client.spec.ts`.
- Event-wake PO crash recovery and command idempotency implemented: `AgentCommandService.issuePurchaseOrder` integrates with `IdempotencyService.runAtomic` keyed to `actor.idempotencyKey` (`event:${event.id}`), atomically committing domain writes, audit rows, and the command outcome so retries return the memoized PO. `AgentWakeService.handleRequisitionApproved` detects existing uncancelled POs on the requisition and recovers them gracefully, marking `AgentRun` as `succeeded` (`recovered: true`), with `ConflictException` intercept guards preventing dead-letter loops. Covered by 5 database-blocked unit tests in `apps/api/test/unit/agent-wake-recovery.spec.ts` (21 test files / 295 unit tests passed).
- The deterministic API extractor is not an OCR implementation. Preserve the existing human-review fallback for binary/unusable documents rather than claiming complete document automation.

### Frontend and scale

- Payment-run and matched-invoice selectors, Intake Queue, Master Data (Vendors), and PO list wired with `PageControls`, count-backed pages (`page` query procedures), search filters, and range counters, ensuring older records remain fully accessible across desks.
- List sorting and queries across Intake, Payment Runs, Audit Trail, Sourcing, Vendors, and POs enforce stable deterministic ordering with primary sort + ID / sequence tie-breakers (`[{ receivedAt: 'desc' }, { id: 'desc' }]`, `[{ at: 'desc' }, { seq: 'desc' }]`, etc.).
- Broad reads resolved by shape: `policy.list` is count-backed via `listInput`; `runTrace` is quota-bounded with summary-only selects; BIR certificates are period-scoped aggregation; IMAP vendor loading is a documented single-tenant design.
- Hot-path indexes added (`20261018000000_hot_path_indexes`) matching measured query patterns: `purchaseOrder(requisitionId)`, `invoice(receivedAt)`, `intakeDocument(receivedAt)`. A DI bootstrap check (`pnpm --filter api di:check`) compiles the AppModule graph in CI before test lanes.
- The desk panels speak one vocabulary for the three states. `apps/web/components/states/` holds the shared pieces built on the shadcn primitives: `EmptyState` (the shadcn `empty` component, with an optional icon tile and an optional action), `PendingState`/`PendingCard`/`PendingLabel` (the shadcn `skeleton` and `spinner` components - placeholder rows that keep the page's shape instead of collapsing), `ErrorState` (the shadcn `alert` component, destructive) and `InlineError` (a compact alert for an action that did not go through). Every desk - approvals, exceptions, intake, procurement, finance, master data, delivery recovery, agent runs, audit trail - renders the same components instead of its own paragraph, so an empty list, a loading list and a failed read look the same wherever they appear. The shadcn primitives stay the single source of the visual language; the wrappers only carry the project's wording and spacing.
- Replace hand-maintained response assertions with shared/inferred DTOs where practical.
- Production CSP is now nonce-based (`proxy.ts` per-request nonce + `'strict-dynamic'`, forced dynamic rendering at the root layout via `connection()`, and the `x-nonce` handoff to `next-themes`'s inline bootstrap). The proxy is the single CSP writer; static headers minus CSP (HSTS, nosniff, frame, referrer, permissions) remain in `next.config.ts`, with `/api/auth` still excluded so IdP-controlled SAML POST forms keep rendering. The E2E web server builds and starts the production web app (no longer `next dev`) so browser flows exercise the real script policy every commit, and the production smoke job now asserts that `script-src` carries a nonce without `unsafe-inline`.
- The application shell follows the shadcn `sidebar-08` block ("inset sidebar with secondary navigation"), split into `apps/web/components/sidebar/`: `app-sidebar` (inset rail, org header, footer identity), `nav-desks` (the desks), `nav-queues` (work queues with a per-row action menu), `nav-controls` (oversight and configuration, pinned to the bottom), and `nav-user` (identity, role, sign-out). Because this project runs Base UI rather than Radix, the block's `asChild` composition becomes the `render` prop, and menu labels must sit inside a `Menu.Group` (`DropdownMenuGroup`) or Base UI throws. The navigation model (desks, queues, controls, role gates) lives in `nav-data.ts` instead of inside the shell.
- The way in follows the shadcn `login-01` block: `apps/web/components/login-form.tsx` is the block's form (a card, the email and password fields, the primary action, and a secondary identity-provider action in the place of the block's "Login with Google"), and `apps/web/components/sign-in.tsx` is the block's page around it - the form centred on the muted background. The ten desks render the same component when there is no session, so the way in looks the same wherever a reader lands, and `/login` gives it a URL of its own. Two deliberate deviations: the block's "forgot your password" link is left out (the platform has no self-service reset, and a link that goes nowhere is worse than its absence), and the block's `md:max-w-4xl` container is narrowed to `max-w-sm` (that width exists so the form can sit beside an image; this variant is the form alone). The way-in also owns its loading state: a pending session check draws the shared `PendingCard` ("Checking your session"), the submit action draws the shared spinner while it is in flight (the primary button swaps to a disabled, spinning "Signing in…"), and a signed-in reader hands over to the workspace via `router.replace("/")`. Every desk draws the same `SessionPending` view while its own session check is in flight, so the first paint is stable wherever a reader lands. The gate itself (`apps/web/lib/use-session-gate.ts`) treats only the first answer as "checking": better-auth re-checks the session whenever the window becomes visible again, and a signed-out refetch reports pending even though the answer has not changed, so trusting `isPending` directly would unmount the form and lose the email the reader had typed just by switching to the terminal and back.
- Navigation entries are pages, not scroll targets: the queues that mattered enough for the rail (Approvals `/approvals`, Invoice exceptions `/exceptions`, Agent runs `/agent-runs`) each own a page, and the dashboard keeps only the counts and links. The invoice exception page filters the existing `invoice.page` procedure by `status` — no API change. The rail is three groups with one rule each — Desks (places with content of their own, in workflow order), Queues (work waiting on a person; delivery recovery belongs here, not with the controls) and Controls (oversight and configuration). The desk pages carry their own section headings, so the rail is a flat list (the block's collapsible sub-menus duplicated every panel title). Pages speak one heading language: `PageHeader` for the page title, `PageSection`/`SectionTitle` for its sections, and panels accept a parent-owned heading so a page reads as one flat sequence of titled sections. The landing desk is named "Dashboard" in the rail and breadcrumb.
- The local development environment can run on SQLite instead of PostgreSQL (`pnpm dev:sqlite`, then `AIPMS_ENV_FILE=.env.sqlite pnpm dev` — see docs/local-sqlite.md). The schema stays canonical: the setup generates a provider variant from it, so the two cannot drift; the client loads the SQLite driver on demand, so a production image never ships it. One schema change was needed (`AgentRun.skills` was a native `text[]`; SQLite has no scalar lists, so the canonical schema stores that list as JSON and the API still presents a plain string array). Engine-specific statements branch instead of forking: every advisory lock and row lock goes through one helper (`lockScope`, `lockSelection`) that keeps the PostgreSQL statement byte-identical and omits the lock clause on SQLite, which serialises writers for the whole transaction; the event relay's `FOR UPDATE SKIP LOCKED` claim became a fragment; approval-latency percentiles are computed from the rows with the same linear interpolation; month buckets use `strftime`; skill aggregation uses `json_each`. The local database guards accept a `file:` URL as local while keeping the network path fail-closed. PostgreSQL remains the engine for CI, the images and every deployment.

### Audit, deployment, and tests

- Audit chain verification pins every keyset page to the head sequence captured before the walk (`verifyChain` high-water marker): entries appended during verification belong to the next run, so the scan cannot be extended indefinitely by concurrent writers, while page expectations stay byte-identical for a quiescent trail. Covered by unit tests in `apps/api/test/unit/audit-verification.spec.ts`, including a head-pin test injecting a concurrent writer between head capture and page reads.
- §16.3 tail-truncation detection now works end to end: `audit.checkpoint` issues the chain tip (the newest *hashed* entry — legacy rows are not linked into the chain) for an operator to retain outside the database, and `audit.chain` accepts a retained checkpoint (`{ seq, entryHash }`) and classifies the trail against it — `advanced` (grew past it, entry intact), `truncated` (the trail now ends before it), `rewritten` (the checkpointed entry no longer matches its hash) or `missing` (a hole where the checkpoint was taken). A diverged trail fails verification even when the internal walk is consistent, which is the only way a removed tip is visible. The checkpoint is deliberately not stored beside the trail: a writer that can reach the database could rewrite both, so retention is the operator's job (the audit desk copies it out and pastes it back). Covered by unit tests in `apps/api/test/unit/audit-verification.spec.ts` and a browser spec that copies, pastes and verifies against the live trail. The claim stays scoped: this proves the trail still ends where a retained checkpoint says it did, not that no privileged actor ever held both.
- A hash chain without an independently stored head/checkpoint cannot prove that the tail was not truncated or the entire history rewritten by a sufficiently privileged actor. Embedded-key PO verification proves cryptographic consistency with that key, not external signer trust or legally qualified status. Keep claims aligned with this threat model.
- `scripts/restore.sh:83` fails closed if stopping writers fails, preventing destructive database restoration from racing live application writers.
- Runtime image hardening (`c098b95`): the api/web runtime targets build on a fresh production-only install in a dedicated stage — TypeScript, vitest, Playwright, Nest CLI/schematics/testing, coverage, supertest, and type packages no longer ship in the images — while the TS-source execution contract stays supported by moving the `prisma` CLI, `@swc-node/register`, `@swc/core`, and `typescript` to runtime dependencies and copying the generated Prisma client into the runtime stage. All three targets (api, web, agent; the agent keeps its full workspace because the eve runtime contract is opaque to pnpm pruning) run as the unprivileged `aipms` user with a shared pre-provisioned corepack cache so entrypoints never download at boot. `next start` needs no TypeScript in the web runtime: Node 24 loads `next.config.ts` through the native type-stripping resolver. Validated by the production smoke job (migrate-on-deploy, health, quota enforcement, web security headers, backup/restore round trip).
- Rate-limit and idempotency storage retention/cleanup policy implemented via `RetentionService` (addressing unbounded database growth) guarded by cross-replica lease locks (`AutomationLeaseService`), exposed via `analytics.retention` / `analytics.pruneRetention` tRPC procedures with audit tracking and web cockpit controls.
- API integration isolation is good. The browser suite applies the same fail-closed disposable-database guard (`requireIsolatedTestDatabase()` in `apps/web/playwright.config.ts`, evaluated before webServer boot). The stale-claim follow-up is resolved; the residual `reuseExistingServer: !CI` behavior still trusts an operator-started server's own database choice, which is inherent to server reuse.
- Most important missing tests are cross-domain concurrency/crash scenarios, not additional happy-path unit tests: PO cancellation versus payment, receipt cancellation versus planning, sibling approvals, crash-after-dispatch-claim, raw agent list projection, versioned wake policies, and effective Compose scope overrides.

## Recommended development sequence

1. **Restore a green workspace baseline:** fix the indexed-access type error; run lint, full typecheck, and isolated CI/integration tests.
2. **Close the privacy and cancellation blockers:** shared intake projection; PO cancellation/payment eligibility; per-PO budget commitments; common receipt/payment locking.
3. **Complete durable recovery:** safely dispatch staged unsent messages; detect/reconcile stale sending and QBO claims; recover event commands after post-commit crashes.
4. **Unify controls:** effective container scopes/quotas, command-level accounting, deterministic policy resolution, canonical message parameters.
5. **Complete product workflows:** verified contacts, expired quote handling, usable pagination/selectors, supported partial-invoice rules.
6. **Validate production operation:** disposable PostgreSQL race tests, browser E2E, image smoke, provider staging evidence, off-host backup restore, and finance/legal review.

A rewrite is not recommended. Keep the feature modules, deterministic money/tax engine, capability maps, atomic idempotency, beneficiary snapshots, transactional outbox, and immutable export artifacts. Concentrate changes on shared invariants and validate them through the assembled system.
