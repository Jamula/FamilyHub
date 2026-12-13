# Background reminders, quotas and Google renewal

Issue #9 remains open until its live acceptance checks are independently observed.
This runbook does not authorize provider calls, notifications, deployment, database
migrations, credential activation, publishing changes or spending.

## What each kind of evidence establishes

| Evidence | Establishes | Does not establish |
| --- | --- | --- |
| Synthetic Node tests with disposable SQLite and fake providers | Scheduler entry-point behavior, atomic reminder transactions, audience filtering, durable push claims, shared quota and credential failure boundaries | Native D1/workerd semantics, live scheduled invocation or device delivery |
| Wrangler bundle dry-run | The application bundles for the Worker target | Native job execution, deployment or acceptance |
| Reviewed deployed source/version and trigger configuration | Which source is active and whether the trigger is configured | That a scheduled event ran or delivered anything |
| Scheduled invocation and matching synthetic notice/attempt outcome | The approved background job ran without a Hub request | That the operating system displayed an alert |
| Owner/device observation | A specific approved device visibly received the alert | Other devices, future reliability or exactly-once push visibility |
| Mocked Google renewal | On-demand renewal and safe failure handling in code | Actual project publishing status or a real refresh token's longevity |

The configured schedule described in the issue is every 15 minutes. Treat that as
historical configuration evidence until independently rechecked. Delivery is not
guaranteed at the exact due time. Opening a room also checks due reminders, so a
notice first observed after opening the Hub alone cannot prove unattended delivery.

## Application behavior and recovery

**Reminders:** A transaction inserts a stable `reminder:<id>` notification and marks
the matching pending reminder delivered. Repeated/overlapping ticks do not duplicate
that notice. Future and cancelled reminders are excluded. A transaction failure
leaves the reminder pending; a later tick can retry safely. Preserve the original
identifier rather than creating another reminder to recover a storage failure.
Room reads are restricted to their eligible members.

**Push:** Only opted-in eligible devices receive a generic empty wake-up; reminder
content and room details do not leave the server in the push payload. A durable
notice/device claim precedes the provider attempt. Each invocation selects at most
eight eligible jobs; subsequent invocations drain remaining work within the
existing one-day notice window. A busy backlog can delay or outlive that window.
Notifications older than the subscription are not backfilled.

The policy is **at-most-once attempts**, not guaranteed or exactly-once delivery:
`accepted` means a provider returned success, `failed` means rejection or an
exception, and `claimed` can remain after interruption or lost completion
persistence. A network exception can have an ambiguous remote outcome. None of
these states is automatically replayed. Do not delete claims or create a replacement
reminder just to force another alert. The room notice remains available independently.
An explicitly approved new alert is a new external action, not an automatic retry.
HTTP 404/410 retires the subscription; the device owner can re-enable through the
existing opt-in flow after checking browser permissions. Follow [device acceptance](DEVICES.md).

**AI quota:** Chat and private-record AI share an atomic 80-attempt daily reservation
counter, resetting by UTC date. Exhaustion returns 429 without invoking the model.
Storage failure does not grant a reservation. Disabled AI returns 503 without a
model request. Provider rejection or malformed output returns 503 with no alternative
provider or tool loop. Failed attempts still consume reservations; do not reset the
counter or refund failures to bypass the limit. Shared chat retains its submitted
message on provider failure; private questions/results are not written to rooms.

**Google:** Renewal is on demand when `accessToken` sees less than 60 seconds of
access-token validity remaining; the reminder scheduler does not proactively renew
Google authorization. A successful renewal preserves the existing refresh token and
persists encrypted credentials before returning the new token. Invalid/blank
access tokens or invalid lifetimes are rejected. Failure to persist does not return
the new credential. Do not interpret a stored `connected` status as a live
authorization check.

`invalid_grant` produces safe **Reconnect Google** guidance, including during
private-record AI access. No downstream record read, AI request or external action
is attempted after that renewal failure. Other failures retain sanitized error
responses rather than raw provider details. Reconnect through the existing
owner-only consent flow and approve only the needed permissions; do not repeatedly
reimport a record to repair expired consent. Provider/storage outages require
checking the underlying service before another owner-initiated read. Never log or
publish tokens, authorization codes, provider error descriptions or private records.

## OAuth lifetime and cost limits

[Google's refresh-token rules](https://developers.google.com/identity/protocols/oauth2#expiration)
state that an **External** app in **Testing** receives refresh tokens expiring seven
days after consent, except when requesting only basic name/email/profile scopes.
The Hub's Drive/Calendar scopes are outside that exception. The actual OAuth
project and its publishing status have not been verified by these tests.

While Testing applies, use the owner-consented reconnect path after expiry. A
longer-lived setup requires separately approved publishing/verification of the
correct project followed by the appropriate consent flow; do not assume changing
publishing status extends an already-issued token. Production publishing does not
prevent revocation, inactivity expiry, token-count limits or other Google policy
failures. Do not broaden sharing, add service accounts or request mutation scopes
as a renewal workaround.

[Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)
documents 10,000 free neurons per day with UTC reset; Workers Paid bills usage above
the allocation. An 80-request cap and a 700-output-token cap **do not enforce a
neuron budget or guarantee $0 usage**. Input length, model choice and other account
usage affect the allocation. The actual plan, account consumption and no-overage
controls must be checked separately by the owner before any live AI acceptance
request. Do not exhaust a real provider quota to test failure, upgrade a plan,
purchase credits or enable a paid fallback. Fake-provider errors test the app's
failure path only.

## Local verification

Use the exact Node runtime from `.nvmrc`, currently `26.12.1`, and locked dependencies.
From the repository root on Windows:

```powershell
node --test test\reminder-delivery.test.js test\push.test.js test\push-boundaries.test.js test\quota-reservation.test.js test\google.test.js test\reliability.test.js test\identity.test.js
npm run ci -- --coverage
```

The focused suite covers the scheduled `waitUntil` pipeline without a Hub fetch,
transaction recovery, audience isolation, ambiguous push attempts, batch draining,
shared caller quotas/UTC rollover, encrypted renewal and sanitized reconnect
errors. Full CI adds syntax checks, source coverage and the dry-run bundle. Record
the tested source revision, actual pass/fail/skip counts and line/branch coverage;
compare against the 95%/90% engineering targets without hiding uncovered source.
Do not report the targets as measured results or a dry-run as runtime acceptance.

## Future live acceptance: separate concrete approval required

1. Confirm approval for the exact synthetic reminder text, room audience, due time,
   participating devices and permitted operations. Each device owner controls their
   opt-in. No private record, Google resource identifier or personal address belongs
   in public evidence.
2. Verify the reviewed deployed source/version, required schema metadata and trigger
   configuration using only approved read-only checks. Preserve Access restrictions
   and deployment gates. Missing setup is a blocker, not permission to change it.
3. Create only the approved reminder through the existing owner API/UI. Close the
   Hub on participating devices before it becomes due; do not invoke the scheduler
   manually or open a room during the observation. Record a scheduled invocation,
   matching synthetic notice/attempt outcome, and actual device observation
   separately. Check later invocations for duplicate attempts and confirm audience
   isolation without sending private content.
4. Under separately scoped Google authorization approval, identify the correct
   project's publishing status and verify an authorized harmless read after
   access-token expiry and across the supported consent lifetime. Do not revoke
   production authorization merely to test an error. Synthetic tests establish the
   revoked-token path; a real reconnect is owner initiated when needed.
5. Record source/version, synthetic correlation, approved observation time, device
   type/role and outcome only. Keep any sensitive operational evidence private.
   Distinguish code, native runtime, deployment, configuration, provider acceptance
   and real user acceptance; leave unperformed checks open.

Browser diagnostics remain opt-in and bounded. Existing scheduled-error diagnostics
depend on the telemetry flag and retention caps; absence of a record does not prove
success. Do not enable telemetry or collect raw logs/private screenshots as an
incidental verification step. See [telemetry](TELEMETRY.md) and [deployment recovery](CICD.md).
