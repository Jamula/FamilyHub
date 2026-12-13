# Feedback-to-deployed-fix pilot

This runbook supports [#42](https://github.com/Jamula/FamilyHub/issues/42).
It is a procedure and blank evidence template, not proof of an accepted cycle.
Start with checkpoint A, then complete checkpoint B. No defect is selected by
this document, and approving it authorizes no provider run, publication, credential
or access change, merge, migration or deployment.

## Checkpoints and current boundary

| Checkpoint | Required outcome | What it cannot establish |
| --- | --- | --- |
| A: core factory proof | One existing sanitized, owner-selected issue becomes one authorized cloud-agent PR with a before/after regression, approved rollout, independently verified deployed source and reporting-user acceptance | AI-origin intake, a private feedback receipt or reporting-user AI acceptance unless actually observed |
| B: full acceptance | Supported AI feedback produces a private receipt and one exactly approved sanitized triage issue; the correlated approved fix is deployed and verified by the reporting user through their AI | No substitute based on a mock, planner output, merged badge or website-only self-check |

A may proceed before AI-origin intake acceptance, but only after its own preflight
and exact trial approval. A alone cannot close #42 or unlock
[#43](https://github.com/Jamula/FamilyHub/issues/43). Reuse A evidence for B only
where its actual provenance meets the same requirement. Do not invent AI origin,
backdate events or create a duplicate issue to retrofit A into B. If another run
is needed, it needs separate fresh approval and every applicable gate.

At preparation, live readiness remains unverified: the
[task starter](FACTORY-START.md) and [recovery composition](FACTORY-RECOVERY.md)
are default-disabled, unmounted candidates requiring a trusted host. A synthetic
test is not provider, production-storage or real-client evidence. Recheck current
prerequisite evidence rather than relying on a closed issue label or historical
comment. Source still contains the historical `cyrusjamula/family-hub` target;
verify its authoritative identity and exact binding to `Jamula/FamilyHub` before
any publication or task request. Do not follow redirects or silently rewrite
endpoints to work around that gate.

## Pre-trial gate record

Use `pass`, `fail`, `unverified` or `not run`, with a method and evidence source.
Every applicable pre-trial gate must pass before dispatch. Missing evidence is
not a pass. Sensitive evidence belongs in a restricted owner-controlled record;
public summaries contain only approved sanitized results.

| Gate | Evidence needed | Decision or verification responsibility | Initial status |
| --- | --- | --- | --- |
| Provider and spending, #38 | Current entitlement, least-privilege read/start authentication, correct billing entity, available included capacity and independently evidenced hard no-overage controls for both agent usage and Actions compute; $0 additional spending | Owner authorizes; independent verification records method | Unverified |
| Stop and inspection, #38/#40 | Supported authenticated task/session stop mechanism and authoritative inspection, established before a start; workflow cancellation or a UI control alone is insufficient | Provider/controller reviewer | Unverified |
| Data boundary, #39 | Reviewed immutable source manifest/digests, sanitized prompt and a verified isolated sandbox without production credentials, private records, inherited browser sessions or unrelated connected sources | Owner and data-boundary reviewer | Unverified |
| Trusted execution, #40 | Reviewed live host authentication, current exact-scope authorization, durable cross-process claim and duplicate suppression, immutable task correlation, pause/cancellation and fail-closed restart/recovery behavior | Controller reviewer | Unverified |
| Repository and scope | Authoritative repository identity, fixed provider/publication target, reviewed base, exact allowed files and dependencies, no overlapping active work or protected scope | Owner and scope reviewer | Unverified |
| Release safety | Required current-head checks, independent review and deployment validation remain enforced; no automatic merge path for the pilot | Release reviewer | Unverified |
| Concrete trial approval | Owner authorizes this exact frozen prompt/model/scope, provider, expiry and at most one live agent after the preceding gates pass | Owner | Not run |
| B-only entry | Verified supported AI intake/private receipt under #41 and applicable #34/#35/#36 evidence; #31 publication/recovery acceptance and exact public-payload approval | Owner and reporting user | Not run |

Use the detailed [provider go/no-go matrix](FACTORY-PROVIDER-GO-NOGO.md),
[data boundary](FACTORY-DATA-BOUNDARIES.md) and
[read-only planner contract](FACTORY.md). Implement missing prerequisites in their
own approved issues, not as incidental pilot work. A label, digest supplied by a
caller, plan approval, historical entitlement or empty task inventory never
authorizes dispatch.

Trial observations, terminal reconciliation, rollout and user acceptance follow
preflight; do not make post-deployment acceptance a circular prerequisite to the
first trial. Conversely, recovering a terminal claim never authorizes release.

## Freeze one owner-selected defect

Keep the complete packet in the restricted approval record. Publish only its
explicitly approved sanitized counterpart.

| Frozen field | Required value |
| --- | --- |
| Defect | One sanitized issue, reporter's stated problem and reproducible expected versus actual behavior |
| Acceptance | Observable success checks and the reporter's agreed verification route; mark A-only limitations |
| Files and dependencies | Exact non-protected allowed files, explicit directory scopes if any, dependency evidence and no overlapping work |
| Source boundary | Reviewed base SHA, immutable input manifest/digests and synthetic fixtures only |
| Regression | A meaningful case that fails before and passes after; relevant denied authorization, invalid input, exception, provider/storage fault, retry or concurrency cases |
| Execution | Exact full prompt and model, provider, entitlement/no-overage evidence, one-agent limit and stop/inspection method |
| Approval | Exact scope digest, current owner approval reference and expiry; separate concrete trial authorization |
| Release | Required checks/reviewer, deployment validation and known-good compatible recovery target; final-head rollout approval remains separate |

Give the defect its own isolated branch/PR. The pilot runbook is not permission
to edit controller, identity, approvals, deployment, migrations or other protected
paths. Any scope/prompt/model change invalidates the corresponding approval and
requires a new frozen packet. Recheck the reviewed base and dependencies at
dispatch; the current starter's `main` reference is not an immutable SHA pin.

## Execute checkpoint A

1. Verify and record all A pre-trial gates and the exact owner's trial approval.
   Recheck them at dispatch. Atomically claim the one shared slot and persist an
   uncertain outcome before the external start using the reviewed controller.
   Do not start a second agent to repair feedback, rebase or retry an unknown run.
2. Correlate authoritative operation, scope, task and every session identity with
   the produced PR. Check all changed paths, including both sides of renames,
   against the frozen scope. Timing, branch names and a stored ID alone are not
   authoritative correlation.
3. Demonstrate the defect regression failing on the pre-fix source and passing on
   the fix with the same meaningful assertion. Use synthetic data and mocked
   providers. Resolve findings within the existing approved run/scope, or stop
   for a new approval when scope changes.
4. Run focused tests and complete `npm run ci` with Node from `.nvmrc` before
   proposing merge. Record the tested SHA, actual results and skips. Measure
   source coverage using the existing coverage command, accounting for omitted
   modules and instrumentation limits; compare overall and critical components
   to 95% line and 90% branch targets. Do not invent coverage, silently exclude
   production logic or claim an observational report enforces a threshold.
5. Require independent explicit approval of the exact final head, successful
   required checks and resolved conversations. Recheck after any new commit or
   base refresh. Obtain the owner's concrete final-head merge/rollout approval;
   preserve manual review, branch protections and the native deployment gate.
6. Follow [deployment and recovery](CICD.md). Keep migrations separate; if
   required, inspect schema metadata and apply only missing reviewed additive
   migrations within exact approval. Record native deployment source and
   independently confirm the active version/traffic and intended behavior.
   A Ready build or merged PR is insufficient. Verify protection using harmless
   synthetic checks without reading family records.
7. Obtain the reporting user's actual fix verification through the approved
   route. Record accepted/rejected/blocked and A-only limitations. Do not call it
   AI acceptance unless it occurred through their verified supported AI.

## Complete checkpoint B

After B's entry gates pass, use the actual supported AI, current member identity
and exact private-submission consent to save minimal harmless feedback. Verify a
durable private receipt and authorized readback; an unmounted adapter or generated
assistant answer is not proof. Follow [feedback boundaries](FEEDBACK.md).

The owner reviews the exact sanitized public title/body, destination and
attribution and approves that publication separately. Publish one triage issue
through the authorized path, correlate it with the private receipt, and preserve
idempotency. Publication approval does not authorize sharing private attachments
or credentials with an agent. If outcome is uncertain, use
[publication recovery](FEEDBACK-RECOVERY.md); never blindly create another issue.
Do not manufacture an uncertain production record to test recovery.

Complete the same frozen-scope, one-agent, regression, review and authorized
rollout requirements for the actual correlated defect. After independently
verifying deployed source, the reporting user must verify the fix through their
supported AI and explicitly accept or reject it. Website triage is optional
administration, not a substitute for the required AI-origin and AI-acceptance
events. If that path is unavailable, B and #42 remain blocked.

## Evidence and measurements

Keep raw evidence and private identifiers in the restricted ledger. This template
contains no live acceptance results.

| Evidence group | Restricted record | Public counterpart after exact approval |
| --- | --- | --- |
| Origin and publication | Consent, durable receipt/readback, exact approved payload, idempotency/recovery and linked issue | Sanitized issue link and pass/blocked status; no receipt ID or report contents |
| Scope and operation | Frozen packet, approval/expiry, authoritative operation/task/session/PR correlation and terminal observations | Sanitized scope and PR references; no prompt, credentials or private task/session IDs |
| Fix and review | Before/after regression results, tested SHA, real coverage/limits, required check and exact-head review evidence | Approved source/check references and actual aggregate results |
| Delivery | Merge SHA, native build source, active version/traffic readback, configuration-presence checks and synthetic smoke result | Separate merged, configuration, deployed-source-verified and behavior-verified states |
| Acceptance | Reporting user's actual verification route and decision, timestamps and intervention events | Accepted/rejected/blocked, A/B distinction and measured aggregate durations/counts |

For each event, record an actual timestamp with timezone, clock/evidence source
and unknowns: `feedback_received`, `issue_created`, `scope_frozen`,
`implementation_approved`, `dispatch_started`, `pr_created`,
`rollout_approval_requested`, `rollout_approved`, `deployed_verified` and
`reporter_accepted`. Also record each distinct approval request and decision,
its approval kind and approved/rejected/withdrawn outcome. Do not infer missing
timestamps or silently combine incompatible clocks.

- Feedback-to-PR = `pr_created - feedback_received`.
- Feedback-to-accepted-fix = `reporter_accepted - feedback_received`; rejected,
  blocked or unverified acceptance has no completed duration.
- Approval wait = sum of distinct completed request-to-decision intervals, with
  publication, implementation/trial and rollout waits shown separately.
  Disclose overlaps; do not subtract a summed overlapping wait from elapsed time
  to invent active-work time. Pending requests remain pending with observed age.
- Owner interventions = actual owner decision/manual-action events, counted once
  per event and categorized as approval, scope change, recovery or troubleshooting.
  Store no message contents in public metrics.

For A without an original AI/private feedback receipt, mark feedback-origin
metrics unavailable. Record `issue_selected` and separately labelled
selected-issue-to-PR/acceptance durations instead; these never satisfy B's
feedback-to-fix measurement.

## Faults, stop and recovery

Use existing [factory suites](../test/factory-start.test.js),
[recovery suites](../test/factory-recovery.test.js),
[scope/execution suites](../test/factory-execution.test.js),
[feedback suites](../test/feedback.test.js) and
[deployment fixtures](../test/deploy-integration.test.js) as starting points,
not claims that every gate is tested. For the selected behavior, cover relevant
denied/stale approval, entitlement/quota failure, duplicate/concurrent delivery,
uncertain start, provider/storage fault, cancellation without terminal proof,
out-of-scope output, failed CI/review/deployment and rejected user acceptance
using separate offline fault-injection fixtures. Do not introduce production
failures, billable calls or redundant tests just to exercise this document.

Stop on scope/authorization drift, identity mismatch, unknown spending or stop
capability, exhausted included capacity, private-data exposure, uncertain writes,
failed required gates or rejected acceptance. Pause the controller and retain
uncertain claims; do not release based on a timeout or empty/stale inventory.
Cancellation intent is not proof that the task and every session stopped.

Only authenticated authoritative terminal reconciliation for the exact
operation/scope/task may conditionally release that claim to **paused and
dispatch-disabled**, retaining any open PR's scope lock. Missing identity,
contradictory status or ambiguous storage requires separately reviewed recovery.
Recovery grants neither another run nor merge/rollout permission. Code rollback
needs its exact operational approval and does not undo schema or provider actions.

Keep #42 open until the owner confirms every full-cycle acceptance check with
real evidence. Report planned, built, tested, reviewed/merged, configuration,
deployed-source-verified and reporting-user-accepted separately. No automatic
merge, scaling activation, paid usage or public private-data exposure is
authorized by an accepted runbook or checkpoint.
