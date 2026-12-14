# Notification and location acceptance

Each family member uses their own authorized account and enables their own device. Automated fixtures prove application boundaries; they do not prove browser or operating-system delivery. Record only device/browser type, role, pass/fail and time in private rollout notes. Do not publish subscription endpoints, coordinates, private screenshots or permission exports.

## Notifications

1. Open Settings and confirm the displayed person is you. Select **Enable notifications**, then decide whether to allow the browser permission. The Hub must not register a subscription after denial or on an unsupported browser.
2. After browser permission and successful Hub registration, expect **Notifications enabled on this device** only for the endpoint that was registered. A configured server public key or browser subscription alone does not establish registration for the current account or prove delivery. Settings refreshes notification status when opened and when the page becomes visible again, conservatively invalidating cached Hub verification outside a pending lifecycle action. Where supported, tabs also invalidate each other's verification on lifecycle changes using a fixed signal with no account or device data. An existing unverified subscription requires explicitly enabling notifications for the current account again; this does not send a test alert. Enable and Turn off are serialized; both controls and the test-alert control remain unavailable while either lifecycle action is pending. A late test response cannot replace a newer lifecycle status.
3. After approval for the one-device test notification, choose **Send me a test alert** once. The current endpoint must have a successful, still-verified Hub registration on this page; after a reload, failed lifecycle action, invalidation or endpoint replacement, explicitly enable notifications again before testing. The alert is generic: **Family Hub — There is a new update in your hub. Sign in to view it.** Provider acceptance and actual visible delivery are separate checks. Keep the Hub closed or in the background for the delivery observation.
4. Select **Turn off**, verify the status is off, and confirm no subsequent test can be sent without enabling again. Browser permission can remain granted after the subscription is removed. If Hub removal succeeds but browser cleanup fails, the UI reports Hub notifications off and incomplete browser cleanup; retry **Turn off** explicitly. A failed or lost server-removal response leaves Hub registration unverified, not enabled or confirmed off; retry Turn off or explicitly enable to reverify.
5. If the device changes users, disable the previous account's subscription before enabling the next account. The server refuses cross-account transfer and reports a distinct ownership conflict when Turn off cannot delete another account's registration. The browser subscription is still revoked if possible; if browser cleanup also fails, status remains unverified rather than claiming Hub notifications are off. The five-device cap permits renewing an existing device without adding another.
6. For each parent and child, verify room eligibility. Children must never receive Parents notices. Use synthetic, approved notices only; never use private family content for notification testing.

On iPhone/iPad the Hub UI directs users to the installed Home Screen app. If a browser reports unsupported or cannot subscribe in a private window, record that limitation and test a supported normal session. Do not claim an untested browser/device combination works.

Lifecycle serialization applies within one page. Cross-tab signals invalidate displayed verification but do not serialize browser/server mutations. Perform notification lifecycle changes in one tab at a time: an existing concurrent disable/re-enable race can leave an inactive Hub registration consuming a device slot after the shared browser subscription is removed. Retrying Turn off cannot identify the removed subscription's endpoint. Cross-tab mutation coordination and orphan-registration recovery remain outside this change and need separately approved lifecycle work; this PR does not claim that path is fixed.

### Remaining device acceptance

Issue #7 records historical owner-reported normal Edge checks: disable/re-enable succeeded, and one generic alert appeared in Windows notification history. A banner was not observed. These observations do not verify the current deployed revision or any other device. Preserve notification-center delivery and banner presentation as separate results; an absent banner does not negate an observed notification-center entry.

Each device owner first identifies their browser, operating system and normal/installed-app context. The selected combinations are not yet known. Use the following checklist for each combination in **private** rollout notes; record only role, device/browser type, pass/fail/unsupported/pending and time. Do not include names, account mappings, endpoints, coordinates or screenshots in public evidence.

| Check | Historical normal Edge evidence | Remaining acceptance |
|---|---|---|
| Current deployed revision and correct signed-in role | Not established by historical checks | Verify before testing each selected combination |
| Explicit notification permission | Owner-reported enabled state | Each person decides on their own device |
| Provider acceptance | One explicit generic test accepted | Separate approval for each concrete live test |
| Notification-center delivery | Owner-reported visible entry | Observe independently on each selected combination |
| Banner presentation | Not observed | Record separately; owner checks OS/browser settings |
| Disable and re-enable | Owner-reported success | Verify on each selected combination |
| Test blocked after disable and permission revocation | Not established by historical checks | Verify blocked state; never send an extra alert implicitly |
| Shared-device ownership and room isolation | Automated evidence only | Approved synthetic notices and authorized accounts only |
| Optional location acquisition and Clear | Owner-reported local success without attachment | Each owner chooses whether to grant access |
| Location denial/revocation and no background collection | Automated evidence only | Keep chat usable without location; no real-coordinate message needed |

Unknown or untested is **pending**, not unsupported. Record unsupported only after the actual capability check or current official platform guidance establishes the limitation. Do not use a private-window failure as proof that the normal browser is unsupported. Do not change browser policy, notification settings, credentials or access restrictions as part of testing.

Room-isolation checks require an authorized recipient set and separately approved synthetic notices; never use Parents-private content to test children. Stop if the signed-in person changes unexpectedly. Automated tests prove negative recipient boundaries; one observed notification alone cannot prove isolation.

## Optional location

1. Before selecting **Enable location**, expect no location request or background collection. Denial or an unavailable signal must leave chat usable without location.
2. If the user grants access, coordinates are rounded to two decimals and held on the page. Acquiring location alone must not send it to the server.
3. Only checking the explicit attachment option adds that approximate location to the next submitted message. Review the room audience first. The selection clears after submission; the next message must not attach it automatically.
4. **Clear location** removes the page's value, hides the attachment option, and immediately permits another acquisition, including when a location request is still pending: a late result cannot restore the cleared value, replace a newer request's status, or unlock its pending control. Starting another acquisition also clears the previous value and attachment selection, so denial or failure cannot leave stale coordinates attachable. A sign-in lock invalidates pending location results. Revoke browser permission in site settings if desired. Never submit real coordinates just to demonstrate the workflow; automated synthetic coordinates cover attachment behavior.

Clear removes the page's temporary value; it does not revoke the browser permission. Revocation does not itself prove a previously acquired page value was erased: use **Clear location** as well. A permission grant is not consent to attach location or to send a message. Keep diagnostics opt-in off unless separately chosen by the device owner.

## Automated checks

`test/device-client.test.js` uses simulated device APIs and a mocked server for permission denial, unsupported browsers, consent order, partial subscription/unsubscribe failures and recovery, explicit test alerts, location rounding/selection, stale callbacks, sign-in invalidation and shared-device rejection. `test/push-boundaries.test.js` uses disposable SQLite and mocked push providers for encrypted endpoints, concurrent ownership/device-cap enforcement, wrong-owner access, post-disable rejection, concurrent scheduler delivery, child isolation, service failures and retired endpoints. `test/device-service-worker.test.js` verifies generic notification presentation despite unexpected push data and same-origin notification-click routing.

`test/push.test.js` also verifies the distinct disable ownership-conflict response, preservation of another account's registration, and idempotent removal by its owner.

No actual device subscription, push request, location acquisition or provider message occurs in these tests. Live family-device acceptance remains open in issue #7 until independently observed or explicitly recorded as user-reported.

For the scheduler's at-most-once push attempts, failure recovery and the separate
unattended reminder acceptance procedure in issue #9, see
[background reliability](BACKGROUND-RELIABILITY.md). A provider-accepted push is
not proof that a device displayed it.
