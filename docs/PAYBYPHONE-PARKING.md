# PayByPhone parking assistance

Issue: [#113](https://github.com/Jamula/FamilyHub/issues/113).

**Runtime is default-off. No PayByPhone API account, automatic payment, Tesla connection, email ingestion, live deployment, or real transaction is authorized.**

## Supported flow

The authenticated owner can use `/parking.html` after a separately approved rollout configures the feature. Management is owner-only; parents-room access alone does not grant management.

1. Select an administrator-configured zone and vehicle, enter duration, and explicitly verify the posted sign and actual vehicle.
2. Review copy-ready details and choose **Open PayByPhone**. The official mobile website does not receive private details in URL parameters. No session is paid, reserved, or recorded by opening it.
3. In PayByPhone, select the correct session/vehicle/zone, review the exact final cost and duration, complete payment, and wait for successful confirmation. FamilyHub cannot verify payment status.
4. Report the confirmed original start, expiry with timezone, total duration, actual cumulative paid total in minor units, and currency. Explicitly attest successful checkout and consent to parents-room reminders.
5. To extend, complete the extension inside PayByPhone first, then select the existing reported session and record the new confirmed expiry and cumulative total. **Cancel Hub reminders** cancels only Hub reminders; it does not cancel parking or issue a refund.

FamilyHub labels saved sessions **user-reported, not provider-verified**. A configured zone is not a guarantee of correct signage, current tariffs, geographic availability, permitted extensions, or maximum stay. Always check PayByPhone and the physical sign. An unknown/unconfigured zone is rejected rather than guessed. Local tariffs are not used to authorize payments.

The handoff's minutes to buy are separate from the recorded total duration: an extension adds time in PayByPhone but records the entire resulting session window in the Hub. This implementation accepts whole-minute session windows of at least five minutes, bounded by the configured maximum (at most seven days), with a non-future original start within the previous seven days.

## Reminders and delivery limits

Parking reminders use durable, revision-specific IDs, scheduled 15 and 5 minutes before the reported expiry when those lead times are still in the future. They insert notices only into the **parents** room after explicit sharing consent. Notice text includes the reported expiry in UTC, not an inaccurate countdown after a delayed tick.

The existing scheduler checks every **15 minutes**, and opening a room also checks due reminders. Consequently, a 5-minute warning may arrive late or be missed entirely. Undelivered expired, cancelled, and superseded reminders are suppressed. These are best-effort supplementary notices, **not an exact alarm, proof of valid parking, or protection against a citation**. Check PayByPhone yourself and use its own alerts where available.

Existing generic push requires a device's prior opt-in and configured notification service; an in-app notice does not prove a push was received. No new push provider, paid SMS, or email is introduced. Extension/cancellation removes superseded in-app notices and pending work atomically; already delivered browser/OS alerts cannot be recalled. Turning the parking feature off stops parking delivery and removes parking notices at the next room/scheduled reminder check, without requiring the parking migration to exist. An already in-flight external wake-up cannot be recalled.

Queued parking pushes recheck the notice and its active, unexpired session revision when claiming delivery, rather than trusting an earlier job snapshot. Ordinary push work is selected independently first; fresh parking work uses only the remaining capacity within the existing eight-job batch limit, so stale parking cannot fill the ordinary queue. Failures limited to parking delivery, retention, or push selection/claim do not block ordinary reminders, notification reads, or ordinary push delivery. When existing server telemetry is enabled, those failures record only fixed diagnostic metadata, never parking payloads or exception text.

## Discovery: verified capabilities and unknowns

Sources were reviewed during this issue's implementation. Provider capabilities, fees, and regional availability can change.

| Option | Evidence and limits | Recommendation |
|---|---|---|
| Official app / mobile web | The [Mobile Web User Guide](https://support.paybyphone.com/hc/en-001/articles/13061517666449-Mobile-Web-User-Guide) documents choosing a posted location code, vehicle, duration, payment method and summary. Payment options vary by location. | Supported user-mediated handoff. The final cost and confirmation stay inside PayByPhone. |
| Regional handoff | [Compatible devices](https://support.paybyphone.com/hc/en-001/articles/12155553583505-Compatible-devices) explicitly lists `m.paybyphone.com`, `m.paybyphone.fr`, and `m.paybyphone.ch`. | Allowlisted HTTPS destinations only. Runtime catalog regions are US, CA, UK, DE, FR, CH; a configured country is not proof every operator/lot participates. Other regions require separate verification. |
| Extensions | The [official extension guide](https://support.paybyphone.com/hc/en-001/articles/12255525890833-How-do-I-extend-my-parking-session) requires reviewing cost/location/duration/vehicle, completing payment, and receiving confirmation. Maximum-stay and no-return restrictions apply. | Never automatically extend or retry checkout. The Hub rejects expired recorded sessions and disallowed/stale extensions. |
| Partner API | An [official SKIDATA partnership announcement](https://www.paybyphone.com/press-articles/paybyphone-and-skidata) establishes a commercial integration, not FamilyHub API entitlement. Previous notes cited a [third-party API report](https://supergood.ai/api-report-card/paybyphone) for an Apigee portal and OAuth; those claims have not been independently established from official access documentation. | No authorized consumer/personal payment API, supported authentication contract, integration pricing, or FamilyHub entitlement has been verified. This is not proof no API exists. Obtain official permission and documentation before considering an adapter; do not reverse-engineer consumer endpoints. |
| iOS Shortcuts / Siri / App Intents | The compatibility guide documents a Safari home-screen shortcut. That is not evidence of a Siri/App Intent that starts or pays for parking. No supported payment/prefill URL contract was established in this research. | Defer executable voice integration. A future owner-configured shortcut may open the authenticated Hub/official site, but must not claim automatic payment support. |
| Phone / SMS | The extension guide documents region-dependent automated phone/SMS workflows requiring PIN/CVV. The mobile-web guide warns SMS fees may apply. | Do not automate, collect PIN/CVV, or send messages. No additional spending is authorized. |
| Receipts / expenses | [Parking Receipts and Activity History](https://support.paybyphone.com/hc/en-001/articles/14010257480593--Parking-Receipts-and-Activity-History) documents opt-in email receipts, individual PDF downloads, and PDF/CSV export for up to 10 sessions. Guest receipt recovery is limited. | Reported paid totals provide minimal session bookkeeping only, not verified accounting. Mailbox/receipt ingestion is deferred; a sender name alone would not authenticate a receipt. |
| Tesla parked location | GPS alone cannot reliably distinguish adjacent/opposite-side parking zones. The [official billing page](https://developer.tesla.com/docs/fleet-api/billing-and-limits) returned HTTP 403 during research, so previous specific price/free-credit claims are not verified here. | No Fleet API calls, polling, credentials, or assumed free credit. A future authorized parked snapshot could suggest candidates only; require physical-sign and vehicle verification, freshness/accuracy checks, and a hard approved budget. |

The original `src/integrations/paybyphone.js` remains an **unmounted synthetic prototype**. Its optional provider interface, Tesla suggestions, receipt parser, in-memory confirmation/payment idempotency, and generated reminder objects do not prove supported live integrations. The new runtime imports only pure validation/handoff helpers. It never mounts the prototype's payment execution methods or uses process-local Maps for durable state.

## Persistence, permissions, and privacy

- `parking-api.js` verifies the canonical authenticated owner, rejects revoked/forged/non-owner identities, and gates all exact routes with `PARKING_ENABLED === 'true'` before parking storage access.
- Same-origin JSON POSTs, bounded bodies, exact allowed fields, configured catalog membership, explicit confirmations, and minor-unit amounts are validated. No credential/card fields, raw receipts, or arbitrary freeform provider payloads are accepted.
- `parking-store.js` stores owner ID, opaque vehicle ID, posted zone code/region, original start, reported expiry, amount/currency, revision/state, request digest/replay result, and reminder timing/linkage. No exact coordinates, registration plates, account credentials, or payment instruments are stored in parking tables.
- D1 transactions insert a unique owner/request key and execution token, then conditionally mutate the session and reminder revision in the same batch. Replays return the original result even after catalog changes or an overlapping identical mutation, altered payloads conflict, and concurrent starts or extensions cannot create two active sessions for the same owner's vehicle. There is a 100-retained-session cap.
- Extensions require the current revision, preserve zone/vehicle/start/currency, advance expiry, and do not reduce the reported cumulative paid total. Cancellation cannot issue a refund or provider request.
- Storage failures return an explicit uncertain-save error. Retry the **identical key and details**, not checkout. The UI keeps the unresolved original request in the same browser tab's session storage and disables new mutations until recovery. This is private parking metadata on the device; it is removed after successful recovery or definitive rejection. Closing the tab may discard recovery data; refresh sessions before recording again.
- Access redirects or HTML sign-in responses clear displayed parking data and disable actions without deleting the pending recovery payload. Sign in again and refresh before retrying the original save. Refresh clears prior verification, payment, and sharing attestations before loading selections; an oversized rejected report releases recovery so it can be corrected.
- A bounded cleanup removes parking-owned sessions, requests, reminder rows, notices, and push-delivery linkage 30 days after expiry, or 30 days after cancellation. Unrelated reminders and notices are not changed. Cleanup runs on enabled reads/delivery; while disabled, metadata remains until re-enabled cleanup or a separately approved maintenance operation.
- Identity audit records route/identity attempts using the existing mechanism, not parking payloads. Safe errors do not echo raw bodies. This feature adds no external telemetry or provider calls.

## Local configuration and rollout gate

No live configuration or remote migration is performed by implementing this code. The flag is intentionally absent from committed Wrangler configuration.

Separately approved setup must:

1. Review the final source, required checks, independent current-head review, and additive migration `0010_parking.sql` (or its reviewed successor if numbering changes). Apply only the reviewed missing migration using the existing deployment process.
2. Configure a private runtime `PARKING_CATALOG` with owner-verified supported zones and opaque vehicle IDs. Do not commit real plates, personal mappings, location histories, receipts, or provider secrets.
3. Verify current official regional links and actual posted-zone/vehicle configuration, then separately approve setting `PARKING_ENABLED` to the exact string `true`. Preserve Cloudflare Access, room permissions, credentials, cron, and deployment validation.
4. Verify deployed source/version and disabled/denied/owner flows using harmless synthetic records. Any real checkout, real notification dispatch, or real-device acceptance needs its applicable explicit owner authorization.

Synthetic catalog shape (not a real parking zone or vehicle):

```json
{
  "zones": [{
    "code": "TEST-10",
    "label": "Synthetic lot - not valid for parking",
    "region": "US",
    "currency": "USD",
    "maxStayMinutes": 120,
    "allowExtend": true
  }],
  "vehicles": [{
    "id": "synthetic-car",
    "label": "Synthetic vehicle",
    "plateHint": "DEMO"
  }]
}
```

Changing the catalog does not reconcile real provider sessions. New handoffs and reports require a valid current catalog, but saved-session listing, cancellation, and committed-request replay remain available with missing or malformed catalog configuration. The page shows those sessions and permits cancellation/recovery while keeping new reports and handoffs disabled. Disable the flag to stop management/delivery without deleting durable records. Existing generic push delivery is best-effort and in-flight alerts cannot be recalled.

## Validation and release status

Use the pinned Node runtime from `.nvmrc`. Run focused parking, reminder, permission, and client regressions followed by `npm run ci -- --coverage`. Measure real coverage against the repository's 95% source-line / 90% branch targets and disclose shortfalls. A successful mocked test or dry-run build is not proof of provider access, timely notifications, deployed behavior, or user acceptance.

Local implementation, tests, independent review/merge, deployment, runtime configuration, and live acceptance are separate statuses. No real payment demonstration or completed live integration is claimed by this document.

### Review correction evidence

- Added 22 synthetic regression tests for replay interleavings, competing sessions, catalog-independent recovery/management, isolated parking failures, stale push claims, Access responses, refresh attestations, oversized-report rejection, and ordinary push progress within the eight-job budget. After integrating the updated `main` base and preserving both incoming and parking test additions, the combined parking, push, prototype, reminder, reliability, permission, version, and Google run passed 118 tests with no failures or skips on pinned Node `26.12.1`. The push-queue correction was reproduced by three failing tests before the fix; all three then passed.
- An earlier clean 62-test focused coverage run measured `parking-api.js` at 100% lines / 96.67% branches / 100% functions and `parking-store.js` at 100% lines / 98.46% branches / 100% functions (combined branches: 97.21%). Those two source modules are unchanged by the push-queue correction. These figures do not represent repository-wide coverage or the browser VM.
- The unchanged `npm run ci -- --coverage` entry point passed its syntax phase but still failed before running tests with `spawnSync npm ENOENT` on this Windows host. It was not bypassed or weakened. A local Worker ESM source bundle compiled successfully; this does not replace Wrangler dry-run or required current-head CI.
- No live configuration, migration, deployment, provider request, payment, notification dispatch, or access-policy change was performed. Current-head CI and independent approval remain separate merge gates.

### Initial implementation evidence (before review corrections)

- Pinned Node `26.12.1`: 63 focused parking, prototype, reminder, reliability, and permission regression tests passed, with no skips. This includes 35 new parking behavior tests.
- Clean focused coverage: `parking-api.js` 100% lines / 97.69% branches / 100% functions; `parking-store.js` 100% lines / 98.31% branches / 100% functions. Browser-script tests execute through a VM fake and are not represented in those source-coverage measurements.
- A loopback-only synthetic browser/SQLite harness demonstrated official handoff preparation without navigation/payment, reported-session save, persistence across reload, and cancellation. The temporary server was stopped. No live family records or provider requests were used.
- `npm run ci -- --coverage` was attempted. On this Windows host its existing `spawnSync('npm', ..., {shell:false})` launcher fails with `ENOENT`. A session-only npm-resolution adapter then ran the unchanged CI checks: 633 tests, 591 passed, 40 failed, 2 skipped. The remaining failures are in unchanged deployment subprocess, feedback VM/CRLF, symlink, and SQLite file-cleanup tests. The directly affected reminder mock expectation was updated and passes. **Full CI is not green; no merge readiness or successful overall coverage gate is claimed.**
- Asset generation succeeded. Wrangler dry-run was blocked by the absence of a supported native Windows ARM64 workerd package; restoring optional dependencies did not fix that platform limitation. An explicit local x64 package installation was also refused by npm's platform check; it was not forced. A separate esbuild browser/ESM bundle of the Worker compiled successfully, but is not a substitute for the blocked Wrangler validation gate.
- No production flag, catalog, migration, deployment, sharing policy, credential, or cron was changed. Generated source placeholders are preserved rather than publishing the build bundle. Independent review, a supported-host green CI/dry-run, approved live setup, and real-device acceptance remain outstanding.
