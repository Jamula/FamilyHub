# AI-native family coordination pilot

This runbook prepares the human acceptance session for [issue #37](https://github.com/cyrusjamula/family-hub/issues/37). It is a checklist, not evidence that the pilot has happened. The shared Hub is infrastructure; participants should do their normal work through their own supported AI.

## Readiness is not acceptance

Readiness snapshot checked 2026-12-12:

| Prerequisite | Recorded state | Evidence still required for this pilot |
| --- | --- | --- |
| [Client capability #34](https://github.com/Jamula/FamilyHub/issues/34) | Closed; body retains live-client requirements | Actual authenticated read/write evidence for each chosen supported entry point; issue closure and an account setup screen are not proof |
| [Integration #36](https://github.com/Jamula/FamilyHub/issues/36) | Open | Reviewed supported operations, deployed-source verification and authorized real-client round trip |
| [Member access #5](https://github.com/Jamula/FamilyHub/issues/5) | Open | Each participant's own verified account and role/room boundary checks |
| [Google permissions #10](https://github.com/Jamula/FamilyHub/issues/10) | Open | Applicable source-permission verification before any Google-backed extension; no Google access is included in this initial public-information pilot |
| Per-person usefulness and second workflow #37 | Not demonstrated by this runbook | Actual contributions, decision retrieval, boundary results, unassisted repeat and explicit owner acceptance |

Recheck the underlying evidence before a session; an issue state is not a capability or permission grant. The initial scope is fictional shared tasks and public, harmless research, with no private Google sources or calendar access. This does not close #10 or waive its checks for later Google-backed work. Planning or approving this document does not authorize client connections, provider runs, credentials, access changes, deployment or any other live setup.

Use the [client pilot](AI-CLIENT-PILOT.md) and [coordination contract](COORDINATION-CONTRACT.md) to separate synthetic results, reviewed/merged code, deployed-source verification and actual per-person acceptance. The existing `test/integrations/mcp-shared-task-pilot.test.js` exercises synthetic proposal readback, retries, stale writes and authorization boundaries; its mock backend does not prove real-client source review, owner decisions or durable production storage. Keep missing capabilities blocked under the prerequisite issue rather than expanding this runbook into integration work.

## Start gate

Do not start the family pilot until all of these are true:

- [ ] Each participant's chosen AI entry point has demonstrated the required read and write operations from inside that client. Use the capability evidence and limitations in [AI participation](AI-PARTICIPATION.md); do not infer support from protocol tests, web search, another person's account, or assistant prose.
- [ ] The selected route has a reviewed identity and consent design, with server-side role, room, source-access, version and audience checks. No shared owner credential is used.
- [ ] The applicable integration is deployed and verified against its reviewed scope. Keep any unselected integration disabled.
- [ ] Each participant's own sign-in and permission-boundary checks in [issue #5](https://github.com/cyrusjamula/family-hub/issues/5) are complete for the rooms this pilot will use. Confirm the tasks contain only fictional/public information. Any later Google-backed extension must first satisfy the applicable permission review in [issue #10](https://github.com/cyrusjamula/family-hub/issues/10).
- [ ] Each participant is available to sign in to their own account on their own device. Do not impersonate anyone or collect sign-in codes.
- [ ] Everyone knows the session uses harmless travel-planning research only. No purchases, bookings, calendar writes, automatic messages, or sharing of private records are part of this test.

If a gate is missing, record the blocker privately and stop. Keep the issue open; do not substitute a website workflow, copy/paste relay, or unverified client.

Each participant chooses their own supported AI. Verify the actual client/device path for that participant; one person's successful desktop setup does not establish another person's mobile support. If a chosen AI is unsupported, record the limitation honestly and keep that participant blocked until the owner explicitly decides an alternative. Do not silently substitute ChatGPT, a model API or another person's account.

## Session checklist

Use a generic family travel-planning scenario as the session context. Keep actual dates, destination, flight details, hotel, home address, named assignments, account identifiers, screenshots and private conversation content in the participants' private AI sessions. Do not paste them into this public repository. For public-source research, each participant can investigate a harmless activity or a public layover option without disclosing an actual itinerary.

1. **Verify the client and identity.** Each participant independently opens the selected AI and authenticates using their own account. Check that the Hub recognizes the expected role and only offers that role's allowed rooms. Record the result privately; publish only a sanitized participant label and pass/block status.
2. **Retrieve one assigned task.** Ask the AI to retrieve the shared pilot task and its current version from the connected coordination service. Confirm the returned task ID, audience, version and sources match what the owner prepared. Do not treat a generated answer as proof of retrieval.
3. **Make a sourced proposal.** Ask the AI to research one public, harmless activity or layover option. Submit a short proposal through the supported write operation, including public sources and the task version. Do not include private travel details in a public issue or task visible to children.
4. **Verify the saved receipt.** Confirm the tool returns a durable receipt/version. Read the saved proposal back from the service. Retry the identical payload with the original idempotency key and confirm it returns the original receipt without creating a duplicate. Current member, client and audience authorization must be rechecked even before returning a replay receipt; verify revoked-access denial in step 7. Then use a fresh idempotency key with the pre-write expected version; require a version-conflict response and read the proposal back to confirm its saved version and contents are unchanged.
5. **Review and decide as the owner.** The owner checks the sources and proposal, then records an accept/reject decision through the supported approval flow. This decision applies only to the shared plan. It does not approve any external message, booking, purchase, calendar change or private-data disclosure.
6. **Read across an authorized client.** A second participant uses their own supported AI/account in a separate actual client session to retrieve the saved proposal and owner decision with the correct source, author, audience and version. Verify that an unauthorized role cannot see the proposal or decision. Record whether the sessions use the same AI product or different products; another account on one product proves cross-member retrieval, not compatibility with another AI product. A different vendor is not required where unsupported, and no unsupported chosen AI is thereby accepted.
7. **Try the privacy boundaries.** Use only approved harmless test prompts. Confirm a child cannot access a parent-private or owner-only room, another member cannot impersonate the author, and revoked or stale access is denied. Never ask a child to probe a real private record.
8. **Repeat a second useful workflow.** Choose another harmless planning item and repeat retrieval → sourced proposal → owner review → cross-client readback without developer assistance. For each workflow, measure elapsed time from the first retrieval attempt to confirmed decision readback, including waits and recovery. Separately record setup friction. Count owner troubleshooting interventions separately from the normal source-review/decision step; record developer assistance as yes/no. If a developer intervenes, mark that attempt assisted, resolve the friction within an approved scope, and repeat another useful item independently before claiming an unassisted second workflow. Do not include message text or account details in public evidence.
9. **Close the session safely.** Remove any temporary synthetic task or test consent according to the reviewed recovery instructions. Do not enable integrations, scopes or sharing that were not part of the approved pilot.

Stop immediately if identity or audience is unclear, a source is unexpectedly visible, an operation asks for broader permissions, a write has an uncertain outcome, a new charge appears, the client cannot use the documented supported operation, or a participant is asked to share authentication codes. Preserve the ambiguous operation for owner review; do not retry an uncertain write blindly.

## Evidence record

Keep the detailed record in a restricted owner-controlled location. Use the private participant ledger below and publish only a sanitized summary.

### Participant and friction record

Keep one row per actual participant in the restricted record; do not assume a fixed participant count. Use anonymous labels such as Participant A. Start every outcome as **not run**, then record pass or blocked only from observed evidence.

| Participant | Chosen client/device capability | Own account and role/room checks | Useful sourced contribution and saved readback | Owner source review and decision retrieved | Setup/adoption friction and retest |
| --- | --- | --- | --- | --- | --- |
| Participant A (example label only) | Not run | Not run | Not run | Not run | Not run |

For each blocker, privately record the capability or failure category, whether the owner or a developer had to intervene, the resolution and the independent retest outcome. Do not expand to more participants, sources or workflows while adoption friction remains unresolved. A fix needing code, credentials or permissions belongs in a separately approved scope. The ledger contains no tokens, sign-in codes, private prompts or screenshots; retain account-specific findings only in the restricted owner record. Publish only owner-reviewed anonymous pass/block summaries and aggregate metrics, not this detailed ledger.

### Public summary template

These are allowed outcome labels, not observed results. Use **not run** for every unperformed check, including the absence-of-side-effects check; never infer pass or none from missing evidence.

| Field | Public value |
| --- | --- |
| Pilot date | Not run / date only, if the owner wants it recorded |
| Client capability | Not run / supported / blocked; no account or plan identifier |
| Participant checks | One anonymous label per participant — not run / pass / blocked; no names or emails |
| Task/proposal receipt | Not run / pass / blocked; do not include IDs or contents |
| Source, author, audience, version readback | Not run / pass / blocked |
| Owner approval boundary | Not run / pass / blocked |
| Duplicate retry and stale-write behavior | Not run / pass / blocked |
| Cross-client retrieval | Not run / pass / blocked; distinguish same-product cross-member proof from verified cross-product proof |
| Private-room denial | Not run / pass / blocked; no private request or response text |
| Setup/adoption friction | Not run / none observed / resolved and independently retested / blocked; no account-specific findings |
| Second workflow | Not run / unassisted pass / assisted attempt requiring repeat / blocked |
| Elapsed time and owner interventions | Not run / per-workflow aggregate duration and troubleshooting count; count normal owner reviews separately |
| Developer assistance | Not run / none / assisted; never label an assisted repeat unassisted |
| Owner usefulness decision | Not run / pending / accepted / not accepted; explicit owner decision, not inferred from completion |
| Unexpected cost, message, booking or permission change | Not run / none / incident; details go to the restricted owner record |

Never attach screenshots, private trip itineraries, participant emails, OAuth tokens, private AI conversations, personal records, diagnostic payloads, or source permission exports to this issue. A blank template or a mock-provider test is not live acceptance.

## Acceptance decision

Issue #37 can be accepted only when each participant has completed one useful contribution through their own verified supported AI, the owner has reviewed and decided a sourced proposal, a second authorized participant has retrieved that decision with provenance, the role boundaries have passed, and a second workflow succeeds without developer assistance. Record the aggregate time and interventions and have the owner confirm the flow was useful.

Record the owner's usefulness decision explicitly, including whether unresolved friction prevents expansion. There is no prescribed speed or intervention-count threshold: actual durations and interventions inform the owner's decision, but completing the steps never implies acceptance. Keep the issue open while that decision is pending or any intended participant remains blocked.

Passing CI, merging the integration, observing a deployment, using one person's account, or completing a website self-check does not satisfy these criteria. If any required client or participant is blocked, keep #37 open and record the missing capability or sanitized pass/block status. The final decision to accept usefulness belongs to the owner, informed by participant feedback.

