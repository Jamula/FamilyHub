# Owner-only private records

Private records are separate from both shared rooms. Only the canonical owner,
including an approved alias for that same identity, can import, list, read,
delete or ask about them. Another adult does not inherit this access.

## Import, read and consent

- Import accepts an explicitly selected Google Doc or plain-text file under an
  existing approved Drive root, with confirmation for that import. Downloads are
  limited to 64,000 bytes. It requires explicit `canDownload: true` permission
  and checks access, ancestry and supported type before downloading, then
  rechecks access, ancestry, type, source modification time and Drive's output-only
  monotonic `version` before storing document content. Versions remain exact
  strings, including values larger than JavaScript's safe integer range.
- Document content is encrypted with AES-GCM associated data bound to its
  canonical owner and source ID. The Drive version is stored inside that encrypted
  payload, with no new schema or consent-token service. Record titles, source IDs
  and timestamps are metadata, not encrypted content. Listing exposes metadata only to the owner,
  retaining the existing newest-30-record limit; this PR does not add pagination.
  Before enabling the existing import confirmation, the browser obtains the
  selected file's owner/source deletion generation through the owner-only,
  read-only `GET /api/google/import-generation?fileId=...` endpoint, which returns
  `{fileId, generation}`. An absent counter means generation zero; this lookup
  retains no new owner/source identifiers and makes no Google request.
  Lookup storage failures identify an unavailable Hub import snapshot and require
  reloading before fresh confirmation, without exposing storage exception details.
  The confirmed `POST /api/google/import` includes `expectedGeneration`.
  The server rejects a stale generation before provider requests, and the final
  conditional content upsert requires that same generation still to match.
  Deleting the Hub copy atomically advances its generation through a database
  trigger, invalidating imports confirmed against an older generation, including
  simultaneous first imports.
  Failed imports create no temporary record and cannot remove legacy copies or
  another import's work. A newly confirmed import after deletion is allowed.
  Minimal owner/source generation counters remain after deletion, without
  titles, document ciphertext, questions or answers, to prevent stale writes.
  Imports only read these counters (absence means generation zero); rejected or
  disconnected imports do not retain new owner/source identifiers.
- Reads and private AI questions recheck current Google access, ancestry,
  restrictions and source modification time before decrypting, then compare the
  current Drive version against the encrypted copy before returning content.
  Restoring a writable modification timestamp cannot conceal a changed version.
  Changed sources and legacy copies without a stored Drive version require a new
  confirmed import; legacy copies remain listable and deletable offline.
  Google being disabled or disconnected blocks content reads, imports and
  private AI.
- Each AI submission requires selecting one record, entering a question and
  checking consent to send that record/question to Cloudflare Workers AI. Editing
  either input, refreshing the record list or leaving Advanced clears consent
  and obsolete private output. Submission consumes consent before validation or
  network access, including on failure; retries require fresh confirmation.
  Every successful import, including replacement with the same source timestamp
  or content, assigns a fresh Hub record ID. The request includes that selected
  ID and its listed `sourceModified`; replacement invalidates the old selection
  before quota reservation or provider dispatch. A reimport in another tab cannot
  reuse consent for the old copy. The owner must reload the page, review the
  current copy and confirm the question again; no list-refresh control is implied.
  Starting an import clears private output and consumes import confirmation
  before dispatch. Success and uncertain outcomes refresh metadata without
  retrying the import; failed refreshes leave stale controls cleared.
- Questions are limited to 1,500 characters and selected content to 20,000
  characters for AI. Only the selected document and question are sent. There
  are no action tools, other-record retrieval or paid provider fallback.
- Document content, questions and answers are not written to shared room
  messages, notifications or diagnostics. Answers remain on the private page;
  late responses are discarded after the relevant inputs/view are invalidated.

Checks describe point-in-time authorization, not a transaction with Drive.
Google permission changes after the last check cannot be atomically coupled to
local persistence or provider dispatch.

## Delete a Hub copy

In **Advanced**, confirm the checkbox identifying the particular record and
choose **Delete Hub copy**. This atomically deletes only that owner's imported
row. The Google source, unrelated records and connection credentials are
unchanged. No Google request is needed, and metadata listing/deletion remains
available when Google is disabled or disconnected.
Every entry includes its source ID in the existing selection, read and deletion
controls, preventing ambiguity even when a title itself resembles a source label.

`POST /api/google/delete` requires same-origin JSON with
`{recordId, confirmPrivateDelete: true}`. A successful deletion returns 200;
an absent or differently owned record returns 404 without disclosing ownership.
Concurrent attempts yield one successful deletion and an unavailable result for
the other. Storage failure is an error, not deletion success.

The browser clears cached content, answer, selection and both import/AI consent,
then refreshes the list. If refresh fails after deletion, it reports deletion
success separately and requires reloading rather than offering stale read/delete
controls.
If deletion fails or its response is lost, the browser checks metadata without
retrying deletion. If that check fails, stale controls stay cleared and the owner
must reload. Disconnect clears displayed private data but retains Hub copies
until explicitly deleted. A failed disconnect restores metadata cleanup controls
when the metadata check succeeds, without restoring private output or consent.
An uncertain disconnect also refreshes connection status without repeating the
mutation; if that status is unavailable, the page marks it unverified.
Initialization and successful disconnect also load cleanup metadata despite a
non-authentication connection-status failure, while reporting that failure.
Disconnect invalidates checked import consent and pending preflight responses
before dispatch, including on revocation failure. A new read-only preflight and
fresh confirmation are required afterward; the disconnect is never retried
automatically.
Cleanup-list failures are reported without preventing unrelated Actions and
Reminders from loading. Authentication failures still lock the whole session.
Listing storage errors identify the failed Hub metadata load rather than
suggesting a Google connection problem, without exposing storage details.
It does not erase the Google source.
If sign-in expires while refreshing after deletion, the sign-in lock notice is
preserved. Deletion storage errors request a list refresh rather than suggesting
a Google connection problem; fixed private-read errors identify access/type
checks or the need to reimport a changed source, without exposing record content.
Stale private-read controls after replacement or deletion request a page reload
to review current Hub copies, rather than suggesting a Google connection failure.

Deletion prevents subsequent lookups. It cannot recall a read/provider request
already in flight, remove data already delivered to another tab, or erase content
already sent to the AI provider. An uncertain/lost response is not proof of
deletion; refresh the list before deciding whether another action is needed.
This operation is application-row removal, not a claim about backup retention or
provider retention.

Binding confirmation to the previously obtained generation also rejects an
import paused during identity auditing if deletion advances that generation.
Deletion after the initial server check is fenced by the final conditional
write. A later import requires a fresh generation lookup and confirmation;
this is not a permanent ban on reimporting a deleted copy. These guards apply
only to generation-aware writers, not old running Workers. The separate
owner-approved old-Worker drain remains an unresolved pre-merge rollout gate.

## Automated and live evidence are different

The repository's synthetic tests exercise encrypted import/read, owner and alias
boundaries, wrong encryption associated data, source revocation/change,
download restrictions, import-time changes, explicit consent, provider/quota and
storage failures, deletion ordering, stale browser responses and shared-history
isolation. Providers are mocked and storage is local/in-memory.

| Acceptance check | Automated evidence | Live/manual status |
| --- | --- | --- |
| Select a harmless document within an approved root | Synthetic Google Doc/plain-text import fixtures | Owner selection and authenticated Hub import still required |
| Validate access, ancestry and source version | Rejected import/read/AI cases, including changes during download | Verify deployed behavior using only the selected harmless document |
| Encrypted owner-only storage and other-role denial | Ciphertext/AAD checks, actual route denials and alias tests | Owner retrieval and member denial still require restricted acceptance |
| Exact per-record, per-question consent | Browser invalidation and literal server confirmation tests | Owner must review and confirm the actual question separately |
| No shared-room persistence | Shared-table and sanitized-diagnostic assertions | Restricted synthetic-marker check after authorized request still required |
| Revocation, source changes, disabled integration and deletion | Mocked failure cases and local cleanup/deletion tests | Remaining live cases need separately scoped operational approval |

Passing tests or CI do not close [issue #8](https://github.com/Jamula/FamilyHub/issues/8).
Merged code, deployed source verification and real owner acceptance must be
reported separately.

## Required rollout and rollback ordering

This is a proposed owner-run procedure, not authorization or evidence that it
has been performed. **Do not merge into the deployment-triggering branch until
the owner has approved this concrete rollout and completed the pre-merge gates.**
Preserve the existing manual review and deployment validation gates.

1. On the existing deployed revision, use a separately authorized configuration
   change to disable Google imports (`GOOGLE_ENABLED=false`). Preserve source
   permissions, credentials and Access policies.
   This flag is integration-wide, not imports-only: it also blocks Google
   calendar reads, private-record reads/AI, Google action execution and
   connect/disconnect flows. The owner must explicitly approve that broader
   interruption before changing the flag.
2. Before deploying the new deletion endpoint, retire/drain all prior Worker
   versions and in-flight imports using verified platform controls. A request
   already running on old code does not observe the new flag or generation
   guard and can still write after deletion. If absence of old writers cannot
   be established, leave the PR unmerged and the rollout blocked; do not infer
   safety from a local test, elapsed delay or a successful build.
3. After the drain, separately authorize applying the reviewed additive
   `0012_private_record_generations.sql` migration. Verify schema metadata,
   including its deletion trigger, before the merge-triggered deployment.
   List every pending production migration before using
   `npm run migrate:production`: that command applies all pending files, not
   only this migration. Stop unless every pending file has its own completed
   review and explicit owner authorization; this rollout does not authorize
   applying `0011_benefits.sql` or any other unrelated pending migration.
4. Only then merge/deploy the independently approved head with Google still
   disabled. Verify the deployed version, schema and explicitly authorized
   harmless synthetic cleanup behavior before separately authorizing Google
   reactivation and the live acceptance checklist below.

For rollback, disable new imports first and drain all in-flight import/deletion
requests before switching versions. Retain the additive table/trigger and its
counters; do not drop them as an incidental rollback. Do not mix a generation-
aware deletion endpoint with old unfenced import writers. Re-enabling imports on
any rollback target requires an explicit owner decision after version/drain
verification. No live rollback, configuration or migration action is authorized
here.

Synthetic regressions cover generation ordering and atomic deletion, not control
or drainage of an actual old Worker fleet. That operational ordering remains an
owner-verified pre-merge gate rather than a simulated claim of live acceptance.

## Owner-run live acceptance checklist

This is a procedure, not authorization to execute it. Obtain concrete owner
approval of the document, operations and intended deployment first. Do not read
production secrets, unrelated family records, private conversations or account
exports to perform a coding task.

1. Complete the pre-merge quiesce/drain gates above before a deployment-triggering
   merge. Before deployment, separately review and authorize applying the additive
   `0012_private_record_generations.sql` migration, verifying schema metadata
   first. List all pending migrations and stop unless each file the production
   `npm run migrate:production` command would apply is independently reviewed
   and explicitly authorized; it applies all pending files, not only this
   migration. This checklist does not authorize `0011_benefits.sql` or any other
   unrelated pending migration.
   No remote migration is authorized by this checklist. Verify the
   deployed source/version includes the reviewed changes. Preserve
   Cloudflare Access, member restrictions, existing credentials and approved
   roots. Confirm the provider entitlement, usage controls and $0 additional
   spending. If free/included availability cannot be verified, do not send an
   AI request. Do not change credentials, deployment or feature flags merely to
   enable this checklist.
2. The owner selects or prepares one harmless synthetic document in an existing
   approved root. Include only a made-up marker and public-safe facts. Do not use
   financial, medical, identity, payment, family-chat or private-AI material.
   Historical mention of a test document does not authorize accessing it now.
   Keep its link, private root IDs and content out of the public issue.
3. In the authenticated Hub, confirm current source access and ancestry, approve
   that document's import, then read the imported copy. Within the approved
   operational scope, verify storage/encryption metadata for that synthetic row
   only; do not dump the database, ciphertext or unrelated records. Verify that
   non-owner roles cannot list, read, import, delete or use private AI.
4. Verify no AI request occurs without confirmation. Check consent, then change
   the question or selection and confirm it resets. Only after the owner reviews
   the exact selected record/question, obtain fresh confirmation for that one
   AI request. Do not dispatch a second request automatically on failure.
5. After the separately authorized request, verify the answer is private and no
   synthetic marker/question/answer was added to either shared history. Limit
   any permitted inspection to the synthetic run's records; do not read family
   conversation content to collect evidence.
6. Exercise source edits, source removal/trashed state and revoked access only
   through explicitly approved operations on the synthetic fixture. Reads/AI
   must reject stale or inaccessible sources. Do not revoke a real shared
   credential or change sharing/access policies as an incidental test. Record
   cases not covered by the operational approval as pending.
7. Test disabled-integration behavior only if the concrete rollout authorizes
   the configuration change and restoration. Content access must fail while
   metadata listing and confirmed Hub-copy deletion remain available.
   Otherwise retain the mocked result and mark live configuration testing pending.
8. Delete the synthetic Hub copy through its explicit confirmation; verify its
   next lookup fails and its Google source remains unchanged. Removal of the
   synthetic Google fixture itself is a separate owner action. Do not delete
   any unrelated record or automatically disconnect the owner's connection.
9. Record the tested revision, synthetic case labels, pass/fail results and
   remaining checks without document contents, private IDs, account mappings,
   tokens, screenshots or raw diagnostics. Keep the issue open while any
   acceptance item remains unverified.

See [CONTRIBUTING.md](../CONTRIBUTING.md) for pinned CI, measured coverage,
review and publication requirements.
