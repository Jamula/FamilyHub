import test from 'node:test';
import assert from 'node:assert/strict';
import {
 CAPABILITIES,
 CAPABILITY_MATRIX,
 PROVIDERS,
 ROUTES,
 createBlinkRingHub,
 evaluateCapability,
 sanitizeAuditEntry
} from '../src/home-hub/blink-ring.js';

// Synthetic provider results exercise policy, not exact-model HA compatibility.
function createFixture(overrides = {}) {
 let clock = 1_700_000_000_000;
 const audits = [];
 const members = new Map([
  ['owner-sub', { id: 'cyrus', role: 'owner' }],
  ['parent-sub', { id: 'anhaita', role: 'parent' }],
  ['child-sub', { id: 'iyanah', role: 'child' }]
 ]);
 const devices = new Map([
  ['blink-porch', {
   id: 'blink-porch',
   provider: PROVIDERS.BLINK,
   route: ROUTES.HOME_ASSISTANT,
   room: 'family',
   model: 'Blink Mini 2',
   syncModulePaired: true,
   approvedCapabilities: [
    CAPABILITIES.STATUS_READ,
    CAPABILITIES.EVENTS_READ,
    CAPABILITIES.MEDIA_STILL,
    CAPABILITIES.CONTROL_ARM
   ]
  }],
  ['blink-standalone', {
   id: 'blink-standalone',
   provider: PROVIDERS.BLINK,
   route: ROUTES.HOME_ASSISTANT,
   room: 'parents',
   model: 'Blink Mini',
   syncModulePaired: false,
   armableGroup: false,
   approvedCapabilities: new Set([CAPABILITIES.STATUS_READ, CAPABILITIES.CONTROL_ARM])
  }],
  ['ring-front', {
   id: 'ring-front',
   provider: PROVIDERS.RING,
   route: ROUTES.HOME_ASSISTANT,
   room: 'family',
   model: 'Ring Video Doorbell',
   subscriptionActive: false,
   entityDomains: {
    [CAPABILITIES.EVENTS_READ]: 'event',
    [CAPABILITIES.CONTROL_SIREN]: 'siren',
    [CAPABILITIES.CONTROL_VOLUME]: 'number'
   },
   approvedCapabilities: [
    CAPABILITIES.STATUS_READ,
    CAPABILITIES.EVENTS_READ,
    CAPABILITIES.MEDIA_STILL,
    CAPABILITIES.MEDIA_LIVE_VIEW,
    CAPABILITIES.MEDIA_RECORDING_PLAYBACK,
    CAPABILITIES.CONTROL_SIREN,
    CAPABILITIES.CONTROL_VOLUME
   ]
  }],
  ['ring-subscribed', {
   id: 'ring-subscribed',
   provider: PROVIDERS.RING,
   route: ROUTES.HOME_ASSISTANT,
   room: 'parents',
   model: 'Ring Floodlight Cam',
   subscriptionActive: true,
   entityDomains: {
    [CAPABILITIES.EVENTS_READ]: 'event',
    [CAPABILITIES.CONTROL_SIREN]: 'siren',
    [CAPABILITIES.CONTROL_VOLUME]: 'number'
   },
   approvedCapabilities: [
    CAPABILITIES.STATUS_READ,
    CAPABILITIES.EVENTS_READ,
    CAPABILITIES.MEDIA_STILL,
    CAPABILITIES.MEDIA_LIVE_VIEW,
    CAPABILITIES.MEDIA_RECORDING_PLAYBACK,
    CAPABILITIES.CONTROL_SIREN,
    CAPABILITIES.CONTROL_VOLUME
   ]
  }],
  ['ring-legacy', {
   id: 'ring-legacy',
   provider: PROVIDERS.RING,
   route: ROUTES.HOME_ASSISTANT,
   room: 'family',
   entityDomains: {
    [CAPABILITIES.EVENTS_READ]: 'binary_sensor',
    [CAPABILITIES.CONTROL_SIREN]: 'switch',
    [CAPABILITIES.CONTROL_VOLUME]: 'sensor'
   },
   approvedCapabilities: [
    CAPABILITIES.EVENTS_READ,
    CAPABILITIES.CONTROL_SIREN,
    CAPABILITIES.CONTROL_VOLUME
   ]
  }],
  ['ring-partner', {
   id: 'ring-partner',
   provider: PROVIDERS.RING,
   route: ROUTES.OFFICIAL_API,
   room: 'family',
   approvedCapabilities: [CAPABILITIES.STATUS_READ]
  }]
 ]);

 const calls = { blink: [], ring: [] };
 const defaultProviders = {
  blink: {
   async getStatus({ deviceId }) {
    calls.blink.push(['getStatus', deviceId]);
    return { online: true, armed: true, batteryPercent: 84, wifiRssi: -58, observedAt: clock - 15_000 };
   },
   async getEvents({ deviceId }) {
    calls.blink.push(['getEvents', deviceId]);
    return [
     { eventId: 'b-evt-1', type: 'motion', occurredAt: clock - 20_000, entityDomain: 'blink_motion' }
    ];
   },
   async getMedia({ deviceId, capability }) {
    calls.blink.push(['getMedia', deviceId, capability]);
    return { mediaId: 'blink-still-1', contentType: 'image/jpeg', capturedAt: clock - 10_000 };
   },
   async control({ deviceId, capability, params, requestId }) {
    calls.blink.push(['control', deviceId, capability, params, requestId]);
    return { state: params.armed ? 'armed' : 'disarmed' };
   }
  },
  ring: {
   async getStatus({ deviceId }) {
    calls.ring.push(['getStatus', deviceId]);
    return { online: true, batteryPercent: 92, wifiRssi: -51, observedAt: clock - 10_000 };
   },
   async getEvents({ deviceId }) {
    calls.ring.push(['getEvents', deviceId]);
    return [
     { eventId: 'r-evt-1', type: 'ding', occurredAt: clock - 5_000, entityDomain: 'event' },
     { eventId: 'r-legacy-1', type: 'motion', occurredAt: clock - 4_000, entityDomain: 'binary_sensor' }
    ];
   },
   async getMedia({ deviceId, capability }) {
    calls.ring.push(['getMedia', deviceId, capability]);
    return { mediaId: `ring-media-${capability}`, contentType: 'video/mp4', capturedAt: clock - 5_000 };
   },
   async control({ deviceId, capability, params, requestId }) {
    calls.ring.push(['control', deviceId, capability, params, requestId]);
    return { state: 'applied' };
   }
  }
 };

 const hub = createBlinkRingHub({
  enabled: true,
  resolveMember: async sub => members.get(sub) || null,
  resolveDevice: async id => devices.get(id) || null,
  resolvePolicy: async () => true,
  providers: defaultProviders,
  verifyControlApproval: async ctx => ctx.confirmation === `approve:${ctx.requestId}:${ctx.deviceId}:${ctx.capability}`,
  verifyAiMediaConsent: async ctx => ctx.confirmation === `consent:${ctx.consentId}:${ctx.mediaId}:${ctx.aiProvider}`,
  aiMediaSharingEnabled: false,
  audit: entry => audits.push(entry),
  now: () => clock,
  maxStaleMs: { blink: 60_000, ring: 30_000 },
  retryPolicy: { maxAttempts: 2, minPollIntervalMs: 10_000 },
  dedupeTtlMs: 60_000,
  ...overrides
 });

 return {
  hub,
  audits,
  calls,
  devices,
  members,
  now: () => clock,
  advance: ms => { clock += ms; }
 };
}

test('default-off hub fails closed without calling resolvers, providers, or audit hooks', async () => {
 const bomb = () => { throw Error('must not be called when disabled'); };
 const hub = createBlinkRingHub({
  resolveMember: bomb,
  resolveDevice: bomb,
  resolvePolicy: bomb,
  providers: { blink: { getStatus: bomb }, ring: { getStatus: bomb } },
  verifyControlApproval: bomb,
  verifyAiMediaConsent: bomb,
  audit: bomb
 });
 assert.equal(hub.enabled, false);
 assert.equal(Object.isFrozen(hub), true);
 assert.equal(hub.capabilityMatrix, CAPABILITY_MATRIX);

 for (const res of [
  await hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' }),
  await hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' }),
  await hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL }),
  await hub.controlDevice({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.CONTROL_ARM, requestId: 'req-1' }),
  await hub.reconcileControlRequest({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', requestId: 'req-1', verifiedState: 'disarmed' }),
  await hub.prepareMediaForAi({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL, mediaId: 'm-1', purpose: 'check', aiProvider: 'local' })
 ]) {
  assert.equal(res.ok, false);
  assert.equal(res.code, 'integration_disabled');
 }
});

test('configuration validation rejects malformed options', () => {
 assert.throws(() => createBlinkRingHub({ enabled: 'yes' }), /Invalid Blink\/Ring hub configuration/);
 assert.throws(() => createBlinkRingHub({ enabled: false, aiMediaSharingEnabled: 'true' }), /Invalid Blink\/Ring hub configuration/);
 assert.throws(() => createBlinkRingHub({ enabled: true }), /Invalid Blink\/Ring hub configuration/);
 const base = {
  enabled: true,
  resolveMember: async () => null,
  resolveDevice: async () => null,
  resolvePolicy: async () => false
 };
 assert.throws(() => createBlinkRingHub({ ...base, providers: null }), /Invalid Blink\/Ring hub configuration/);
 assert.throws(() => createBlinkRingHub({ ...base, dedupeTtlMs: 0 }), /Invalid Blink\/Ring hub configuration/);
 assert.throws(() => createBlinkRingHub({ ...base, verifyControlApproval: 'nope' }), /Invalid Blink\/Ring hub configuration/);
 assert.throws(() => createBlinkRingHub({ ...base, verifyAiMediaConsent: 'nope' }), /Invalid Blink\/Ring hub configuration/);
 assert.throws(() => createBlinkRingHub({ ...base, audit: 123 }), /Invalid Blink\/Ring hub configuration/);
});

test('capability matrix enforces Blink/Ring cloud, subscription, Sync Module, partner API, and HA 2026.11 limits', () => {
 assert.equal(evaluateCapability({ provider: 'other', capability: CAPABILITIES.STATUS_READ }).code, 'provider_unsupported');
 assert.equal(evaluateCapability({ provider: PROVIDERS.BLINK, route: 'local', capability: CAPABILITIES.STATUS_READ }).code, 'route_unsupported');
 assert.equal(evaluateCapability({ provider: PROVIDERS.BLINK, route: ROUTES.OFFICIAL_API, capability: CAPABILITIES.STATUS_READ }).reason, 'blink_official_api_unavailable');
 assert.equal(evaluateCapability({ provider: PROVIDERS.RING, route: ROUTES.OFFICIAL_API, capability: CAPABILITIES.STATUS_READ }).reason, 'ring_partner_api_ineligible');
 assert.equal(evaluateCapability({ provider: PROVIDERS.BLINK, capability: 'unknown.cap' }).code, 'capability_unsupported');

 // Blink HA: no live camera viewing, no two-way audio, Sync Module pairing required for arming
 const blinkLive = evaluateCapability({ provider: PROVIDERS.BLINK, capability: CAPABILITIES.MEDIA_LIVE_VIEW });
 assert.equal(blinkLive.supported, false);
 assert.equal(blinkLive.reason, 'blink_live_view_unsupported');

 const blinkAudio = evaluateCapability({ provider: PROVIDERS.BLINK, capability: CAPABILITIES.MEDIA_TWO_WAY_AUDIO });
 assert.equal(blinkAudio.supported, false);
 assert.equal(blinkAudio.reason, 'blink_two_way_audio_unsupported');

 const blinkUnpairedArm = evaluateCapability({ provider: PROVIDERS.BLINK, capability: CAPABILITIES.CONTROL_ARM, device: { syncModulePaired: false } });
 assert.equal(blinkUnpairedArm.supported, false);
 assert.equal(blinkUnpairedArm.code, 'device_pairing_required');
 assert.equal(evaluateCapability({ provider: PROVIDERS.BLINK, capability: CAPABILITIES.CONTROL_ARM, device: { armableGroup: true } }).supported, true);

 // Hub policy still denies talk despite HA preview support; playback is subscription-gated.
 assert.equal(evaluateCapability({ provider: PROVIDERS.RING, capability: CAPABILITIES.MEDIA_LIVE_VIEW }).supported, true);
 const ringAudio = evaluateCapability({ provider: PROVIDERS.RING, capability: CAPABILITIES.MEDIA_TWO_WAY_AUDIO });
 assert.equal(ringAudio.supported, false);
 assert.equal(ringAudio.reason, 'ring_two_way_audio_unsupported');

 const ringRecNoSub = evaluateCapability({ provider: PROVIDERS.RING, capability: CAPABILITIES.MEDIA_RECORDING_PLAYBACK, device: { subscriptionActive: false } });
 assert.equal(ringRecNoSub.supported, false);
 assert.equal(ringRecNoSub.code, 'subscription_required');

 const ringRecSub = evaluateCapability({ provider: PROVIDERS.RING, capability: CAPABILITIES.MEDIA_RECORDING_PLAYBACK, device: { subscriptionActive: true } });
 assert.equal(ringRecSub.supported, true);

 const deprecatedDing = evaluateCapability({
  provider: PROVIDERS.RING,
  capability: CAPABILITIES.EVENTS_READ,
  device: { entityDomains: { [CAPABILITIES.EVENTS_READ]: 'binary_sensor' } }
 });
 assert.equal(deprecatedDing.supported, false);
 assert.equal(deprecatedDing.code, 'deprecated_entity_domain');
 assert.equal(deprecatedDing.expectedDomain, 'event');

 const deprecatedSiren = evaluateCapability({
  provider: PROVIDERS.RING,
  capability: CAPABILITIES.CONTROL_SIREN,
  device: { entityDomains: { [CAPABILITIES.CONTROL_SIREN]: 'switch' } }
 });
 assert.equal(deprecatedSiren.code, 'deprecated_entity_domain');

 const deprecatedVol = evaluateCapability({
  provider: PROVIDERS.RING,
  capability: CAPABILITIES.CONTROL_VOLUME,
  device: { entityDomains: { [CAPABILITIES.CONTROL_VOLUME]: 'sensor' } }
 });
 assert.equal(deprecatedVol.code, 'deprecated_entity_domain');

 const badDomain = evaluateCapability({
  provider: PROVIDERS.RING,
  capability: CAPABILITIES.CONTROL_VOLUME,
  device: { entityDomains: { [CAPABILITIES.CONTROL_VOLUME]: 'light' } }
 });
 assert.equal(badDomain.code, 'invalid_entity_domain');
});

test('default-deny per-member, per-room, device approval, and policy boundaries block unauthorized access', async () => {
 let policyResult = true;
 const f = createFixture({
  resolvePolicy: async ({ member, capability }) => {
   if (policyResult === 'throw') throw Error('policy db failed');
   if (member.id === 'iyanah' && capability === CAPABILITIES.MEDIA_STILL) return false;
   return policyResult;
  }
 });

 // Invalid request parameters
 assert.equal((await f.hub.queryStatus({ subject: 'bad space', room: 'family', deviceId: 'blink-porch' })).code, 'invalid_request');
 assert.equal((await f.hub.queryStatus({ subject: 'owner-sub', room: 'garage', deviceId: 'blink-porch' })).code, 'invalid_request');

 // Unknown member
 assert.equal((await f.hub.queryStatus({ subject: 'unknown-sub', room: 'family', deviceId: 'blink-porch' })).code, 'authorization_denied');

 // Child denied parents room
 assert.equal((await f.hub.queryStatus({ subject: 'child-sub', room: 'parents', deviceId: 'ring-subscribed' })).code, 'authorization_denied');

 // Cross-room device access denied even for owner (ring-subscribed belongs to parents, not family)
 assert.equal((await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'ring-subscribed' })).code, 'authorization_denied');

 // Unknown device denied
 assert.equal((await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'missing-cam' })).code, 'authorization_denied');

 // Policy denies child media access, allows child status read in family room
 assert.equal((await f.hub.requestMedia({ subject: 'child-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL })).code, 'authorization_denied');
 assert.equal((await f.hub.queryStatus({ subject: 'child-sub', room: 'family', deviceId: 'blink-porch' })).ok, true);

 // Unapproved capability on device (blink-standalone only approved for status.read + control.arm, not events.read)
 assert.equal((await f.hub.queryEvents({ subject: 'owner-sub', room: 'parents', deviceId: 'blink-standalone' })).code, 'capability_unapproved');

 // Official API route remains policy-blocked despite documented developer/private app paths.
 assert.equal((await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'ring-partner' })).code, 'route_ineligible');

 // Deprecated HA <2026.11 Ring entity domain denied at runtime
 assert.equal((await f.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'ring-legacy' })).code, 'deprecated_entity_domain');

 // Policy returning non-boolean truthy or throwing fails closed
 policyResult = 'allow';
 assert.equal((await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' })).code, 'authorization_denied');
 policyResult = 'throw';
 assert.equal((await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' })).code, 'authorization_denied');
 assert.equal(f.calls.ring.length, 0);

 // Member/device resolver failures fail closed
 const brokenMemberHub = createFixture({ resolveMember: async () => { throw Error('auth down'); } }).hub;
 assert.equal((await brokenMemberHub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).code, 'authorization_unavailable');

 const brokenDeviceHub = createFixture({ resolveDevice: async () => { throw Error('registry down'); } }).hub;
 assert.equal((await brokenDeviceHub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).code, 'device_unavailable');
});

test('stale polled data, Blink poll throttling, and concurrent read coalescing', async () => {
 let observedOffset = 15_000;
 let releaseSlowStatus;
 let releaseSlowEvents;
 let releaseSlowMedia;
 let slowStatusOnce = true;
 let slowEventsOnce = true;
 let slowMediaOnce = true;
 let mediaSeq = 0;
 const f = createFixture({
  providers: {
   blink: {
    async getStatus({ deviceId }) {
     f.calls.blink.push(['getStatus', deviceId]);
     if (slowStatusOnce) {
      slowStatusOnce = false;
      await new Promise(resolve => { releaseSlowStatus = resolve; });
     }
     return { online: true, armed: true, batteryPercent: 80, wifiRssi: -60, observedAt: f.now() - observedOffset };
    },
    async getEvents({ deviceId }) {
     f.calls.blink.push(['getEvents', deviceId]);
     if (slowEventsOnce) {
      slowEventsOnce = false;
      await new Promise(resolve => { releaseSlowEvents = resolve; });
     }
     return [{ eventId: 'blink-evt-1', type: 'motion', occurredAt: f.now() - 5_000, entityDomain: 'blink' }];
    },
    async getMedia({ deviceId, capability }) {
     f.calls.blink.push(['getMedia', deviceId, capability]);
     if (slowMediaOnce) {
      slowMediaOnce = false;
      await new Promise(resolve => { releaseSlowMedia = resolve; });
     }
     mediaSeq++;
     return { mediaId: `blink-still-${mediaSeq}`, contentType: 'image/jpeg', capturedAt: f.now() - 4_000 };
    }
   }
  }
 });

 // Two concurrent status reads coalesce into a single Blink cloud poll
 const p1 = f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 const p2 = f.hub.queryStatus({ subject: 'parent-sub', room: 'family', deviceId: 'blink-porch' });
 await new Promise(r => setImmediate(r));
 releaseSlowStatus();
 const [r1, r2] = await Promise.all([p1, p2]);
 assert.equal(r1.ok, true);
 assert.equal(r2.ok, true);
 assert.equal(r1.freshness, 'fresh');
 assert.equal(r1.stale, false);
 assert.equal(r1.cloudDependent, true);
 assert.equal(r1.polled, true);
 assert.equal(f.calls.blink.filter(c => c[0] === 'getStatus').length, 1);

 // Within minPollIntervalMs (10s), cached snapshot is returned without re-polling Blink
 f.advance(5_000);
 const cached = await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(cached.ok, true);
 assert.equal(cached.cached, true);
 assert.equal(cached.attempts, 0);
 assert.equal(f.calls.blink.filter(c => c[0] === 'getStatus').length, 1);

 // Advance past minPollIntervalMs and return stale observedAt (>60s)
 f.advance(10_000);
 observedOffset = 90_000;
 const staleOk = await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(staleOk.ok, true);
 assert.equal(staleOk.stale, true);
 assert.equal(staleOk.freshness, 'stale');
 assert.equal(staleOk.ageMs, 90_000);

 // rejectStale blocks both cached stale and freshly-fetched stale snapshots
 const staleCachedRejected = await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', rejectStale: true });
 assert.equal(staleCachedRejected.ok, false);
 assert.equal(staleCachedRejected.code, 'stale_data');

 f.advance(15_000);
 const staleFreshRejected = await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', rejectStale: true });
 assert.equal(staleFreshRejected.ok, false);
 assert.equal(staleFreshRejected.code, 'stale_data');

 // Missing/future timestamp yields unknown freshness and stale: true
 f.advance(15_000);
 observedOffset = -60_000;
 const futureTs = await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(futureTs.ok, true);
 assert.equal(futureTs.freshness, 'unknown');
 assert.equal(futureTs.stale, true);
 assert.equal(futureTs.observedAt, null);

 // Five simultaneous event reads coalesce into a single Blink getEvents call
 const evtPromises = Array.from({ length: 5 }, (_, idx) =>
  f.hub.queryEvents({ subject: idx % 2 === 0 ? 'owner-sub' : 'parent-sub', room: 'family', deviceId: 'blink-porch' })
 );
 await new Promise(r => setImmediate(r));
 releaseSlowEvents();
 const evtResults = await Promise.all(evtPromises);
 assert.equal(f.calls.blink.filter(c => c[0] === 'getEvents').length, 1);
 for (const res of evtResults) {
  assert.equal(res.ok, true);
  assert.equal(res.cached, false);
  assert.equal(res.attempts, 1);
  assert.equal(res.events.length, 1);
 }

 // Immediate event repeat within minPollIntervalMs returns cached result without calling provider
 f.advance(5_000);
 const cachedEvts = await f.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(cachedEvts.ok, true);
 assert.equal(cachedEvts.cached, true);
 assert.equal(cachedEvts.attempts, 0);
 assert.equal(cachedEvts.events.length, 0);
 assert.equal(cachedEvts.deduplicatedCount, 1);
 assert.equal(f.calls.blink.filter(c => c[0] === 'getEvents').length, 1);

 // After minPollIntervalMs (still within dedupeTtlMs), provider is re-polled and duplicates are filtered
 f.advance(10_000);
 const repolledEvts = await f.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(repolledEvts.ok, true);
 assert.equal(repolledEvts.cached, false);
 assert.equal(repolledEvts.attempts, 1);
 assert.equal(repolledEvts.events.length, 0);
 assert.equal(repolledEvts.deduplicatedCount, 1);
 assert.equal(f.calls.blink.filter(c => c[0] === 'getEvents').length, 2);

 // Five simultaneous media.still reads coalesce into a single Blink getMedia call
 const mediaPromises = Array.from({ length: 5 }, () =>
  f.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL })
 );
 await new Promise(r => setImmediate(r));
 releaseSlowMedia();
 const mediaResults = await Promise.all(mediaPromises);
 assert.equal(f.calls.blink.filter(c => c[0] === 'getMedia').length, 1);
 for (const res of mediaResults) {
  assert.equal(res.ok, true);
  assert.equal(res.cached, false);
  assert.equal(res.attempts, 1);
  assert.equal(res.mediaId, 'blink-still-1');
 }

 // Immediate media repeat within minPollIntervalMs returns cached handle without calling provider
 f.advance(5_000);
 const cachedMedia = await f.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL });
 assert.equal(cachedMedia.ok, true);
 assert.equal(cachedMedia.cached, true);
 assert.equal(cachedMedia.attempts, 0);
 assert.equal(cachedMedia.mediaId, 'blink-still-1');
 assert.equal(cachedMedia.ageMs, 9_000);
 assert.equal(f.calls.blink.filter(c => c[0] === 'getMedia').length, 1);

 // After minPollIntervalMs, media refreshes from provider
 f.advance(10_000);
 const refreshedMedia = await f.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL });
 assert.equal(refreshedMedia.ok, true);
 assert.equal(refreshedMedia.cached, false);
 assert.equal(refreshedMedia.attempts, 1);
 assert.equal(refreshedMedia.mediaId, 'blink-still-2');
 assert.equal(f.calls.blink.filter(c => c[0] === 'getMedia').length, 2);
});

test('unavailable providers, bounded transient retries, non-retryable auth errors, throttling cooldowns, and event deduplication', async () => {
 // Missing provider adapters fail closed (also exercises default clock/retry/stale/no-audit config)
 const emptyProvidersHub = createBlinkRingHub({
  enabled: true,
  resolveMember: async () => ({ id: 'cyrus', role: 'owner' }),
  resolveDevice: async id => ({
   id,
   provider: id === 'blink-porch' ? PROVIDERS.BLINK : PROVIDERS.RING,
   room: 'family',
   approvedCapabilities: id === 'no-caps' ? undefined : [CAPABILITIES.STATUS_READ, CAPABILITIES.EVENTS_READ, CAPABILITIES.MEDIA_STILL]
  }),
  resolvePolicy: async () => true
 });
 assert.equal((await emptyProvidersHub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).code, 'provider_unavailable');
 assert.equal((await emptyProvidersHub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' })).code, 'provider_unavailable');
 assert.equal((await emptyProvidersHub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL })).code, 'provider_unavailable');
 assert.equal((await emptyProvidersHub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'no-caps' })).code, 'capability_unapproved');

 // Blink events polling & media default contentType fallback
 const blinkBasic = createFixture({
  providers: {
   blink: {
    async getEvents() {
     return [
      { eventId: 'b-1', type: 'motion', occurredAt: blinkBasic.now() - 3_000, entityDomain: 'blink' },
      { eventId: 'b-2', type: 'arm', occurredAt: blinkBasic.now() - 2_000 }
     ];
    },
    async getMedia() {
     return { mediaId: 'blink-raw-1', capturedAt: blinkBasic.now() - 1_000 };
    }
   }
  }
 });
 const blinkEvts = await blinkBasic.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(blinkEvts.ok, true);
 assert.deepEqual(blinkEvts.events.map(e => e.entityDomain), ['blink', null]);
 const blinkMedia = await blinkBasic.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL });
 assert.equal(blinkMedia.ok, true);
 assert.equal(blinkMedia.contentType, 'application/octet-stream');

 // Transient 503 & explicit retryable errors retry; non-retryable 401/403 (even if retryable: true) & string throws do NOT retry
 let statusAttempts = 0;
 let eventAttempts = 0;
 let mediaAttempts = 0;
 let blinkRetryAttempts = 0;
 let ringEventTimestamp = null;
 const f = createFixture({
  providers: {
   blink: {
    async getStatus() {
     blinkRetryAttempts++;
     if (blinkRetryAttempts === 1) throw { retryable: true, message: 'transient upstream glitch' };
     if (blinkRetryAttempts === 2) throw 'non-object-failure';
     if (blinkRetryAttempts === 3) {
      const err = Error('forbidden 2FA challenge');
      err.statusCode = 403;
      err.retryable = true;
      err.code = 'ETIMEDOUT';
      throw err;
     }
     const err = Error('explicitly non-retryable 503');
     err.status = 503;
     err.retryable = false;
     throw err;
    }
   },
   ring: {
    async getStatus() {
     statusAttempts++;
     if (statusAttempts === 1) {
      const err = Error('upstream 503');
      err.status = 503;
      throw err;
     }
     return { online: true, observedAt: f.now() - 2_000 };
    },
    async getEvents() {
     eventAttempts++;
     if (eventAttempts === 1) {
      const err = Error('unauthorized 2FA expired');
      err.status = 401;
      err.retryable = true;
      throw err;
     }
     if (ringEventTimestamp === null) ringEventTimestamp = f.now();
     return [
      { eventId: 'evt-1', type: 'ding', occurredAt: ringEventTimestamp - 2_000, entityDomain: 'event' },
      { type: 'motion', occurredAt: ringEventTimestamp - 1_000, entityDomain: 'event' },
      { eventId: 'legacy-1', type: 'motion', occurredAt: ringEventTimestamp - 1_000, entityDomain: 'binary_sensor' },
      null
     ];
    },
    async getMedia() {
     mediaAttempts++;
     const err = new Error('timeout');
     err.name = 'AbortError';
     throw err;
    }
   }
  }
 });

 const blinkRetryFail = await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(blinkRetryFail.ok, false);
 assert.equal(blinkRetryFail.attempts, 2);
 assert.equal(blinkRetryFail.retryAfterMs, 10_000);

 // Failed poll enforces cooldown so immediate retry does not hit provider
 const blinkInCooldown = await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(blinkInCooldown.ok, false);
 assert.equal(blinkInCooldown.code, 'provider_unavailable');
 assert.equal(blinkInCooldown.attempts, 0);
 assert.equal(blinkRetryAttempts, 2);

 // 403 with retryable: true and ETIMEDOUT NEVER retries (attempts === 1)
 f.advance(10_000);
 const forbiddenFail = await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(forbiddenFail.ok, false);
 assert.equal(forbiddenFail.code, 'provider_unavailable');
 assert.equal(forbiddenFail.attempts, 1);

 // Non-auth error with retryable: false does not retry (attempts === 1)
 f.advance(10_000);
 const nonRetryable503 = await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(nonRetryable503.ok, false);
 assert.equal(nonRetryable503.attempts, 1);

 const statusRes = await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(statusRes.ok, true);
 assert.equal(statusRes.attempts, 2);

 // 401 with retryable: true NEVER retries (attempts === 1) and triggers shared device cooldown
 const authFail = await f.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(authFail.ok, false);
 assert.equal(authFail.code, 'provider_unavailable');
 assert.equal(authFail.attempts, 1);
 assert.equal(authFail.retryAfterMs, 10_000);

 // Shared device cooldown blocks requestMedia immediately after failed queryEvents
 const mediaCooldown = await f.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front', capability: CAPABILITIES.MEDIA_LIVE_VIEW });
 assert.equal(mediaCooldown.ok, false);
 assert.equal(mediaCooldown.code, 'provider_unavailable');
 assert.equal(mediaCooldown.attempts, 0);
 assert.equal(mediaAttempts, 0);

 // After cooldown elapses, AbortError exhausts maxAttempts (2)
 f.advance(10_000);
 const mediaFail = await f.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front', capability: CAPABILITIES.MEDIA_LIVE_VIEW });
 assert.equal(mediaFail.ok, false);
 assert.equal(mediaFail.code, 'provider_unavailable');
 assert.equal(mediaFail.attempts, 2);

 // Event polling filters legacy binary_sensor and deduplicates repeated events across polls
 f.advance(10_000);
 const poll1 = await f.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(poll1.ok, true);
 assert.equal(poll1.events.length, 2);
 assert.equal(poll1.deduplicatedCount, 0);
 assert.deepEqual(poll1.events.map(e => e.type), ['ding', 'motion']);

 // Immediate repeat hits events cache without re-polling provider
 const poll2 = await f.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(poll2.ok, true);
 assert.equal(poll2.cached, true);
 assert.equal(poll2.attempts, 0);
 assert.equal(poll2.events.length, 0);
 assert.equal(poll2.deduplicatedCount, 2);

 // Advancing past minPollIntervalMs re-polls provider and exercises seenEvents deduplication
 f.advance(10_000);
 const poll2Fresh = await f.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(poll2Fresh.ok, true);
 assert.equal(poll2Fresh.cached, false);
 assert.equal(poll2Fresh.attempts, 1);
 assert.equal(poll2Fresh.events.length, 0);
 assert.equal(poll2Fresh.deduplicatedCount, 2);

 // After dedupeTtlMs elapses, events can be observed again if emitted anew
 f.advance(65_000);
 const poll3 = await f.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(poll3.ok, true);
 assert.equal(poll3.events.length, 2);

 // HTTP 429 and Retry-After hints never retry immediately and enforce shared cooldown across all read paths
 let throttleMode = 'status429';
 let throttleStatusCalls = 0;
 let throttleEventCalls = 0;
 let throttleMediaCalls = 0;
 let releaseConcurrentEvents;
 const throttleFixture = createFixture({
  providers: {
   blink: {
    async getStatus() {
     throttleStatusCalls++;
     if (throttleMode === 'status429') {
      const err = Error('too many requests');
      err.status = 429;
      err.retryable = true;
      err.retryAfterMs = 25_000;
      throw err;
     }
     if (throttleMode === 'concurrent429') {
      const err = Error('rate limited');
      err.status = 429;
      err.retryAfterMs = 30_000;
      throw err;
     }
     return { online: true, armed: true, observedAt: throttleFixture.now() - 1_000 };
    },
    async getEvents() {
     throttleEventCalls++;
     if (throttleMode === 'events429') {
      const err = Error('rate limited events');
      err.status = 429;
      err.retryAfter = 15;
      throw err;
     }
     if (throttleMode === 'concurrent429') {
      await new Promise(resolve => { releaseConcurrentEvents = resolve; });
      const err = Error('downstream failure');
      err.status = 500;
      err.retryable = false;
      throw err;
     }
     return [{ eventId: 'ok-evt', type: 'motion', occurredAt: throttleFixture.now() - 1_000 }];
    },
    async getMedia() {
     throttleMediaCalls++;
     if (throttleMode === 'mediaHeaderHint') {
      const err = Error('slow down');
      err.status = 503;
      err.headers = { 'retry-after': '12' };
      throw err;
     }
     return { mediaId: 'ok-media', contentType: 'image/jpeg', capturedAt: throttleFixture.now() - 1_000 };
    }
   }
  }
 });

 const t429 = await throttleFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(t429.ok, false);
 assert.equal(t429.code, 'provider_throttled');
 assert.equal(t429.attempts, 1);
 assert.equal(t429.retryAfterMs, 25_000);
 assert.equal(throttleStatusCalls, 1);

 // Shared cooldown blocks status, events, and media reads until Retry-After elapses
 throttleFixture.advance(5_000);
 const blockedStatus = await throttleFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 const blockedEvents = await throttleFixture.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 const blockedMedia = await throttleFixture.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL });
 assert.equal(blockedStatus.code, 'provider_throttled');
 assert.equal(blockedStatus.attempts, 0);
 assert.equal(blockedStatus.retryAfterMs, 20_000);
 assert.equal(blockedEvents.code, 'provider_throttled');
 assert.equal(blockedEvents.attempts, 0);
 assert.equal(blockedEvents.retryAfterMs, 20_000);
 assert.equal(blockedMedia.code, 'provider_throttled');
 assert.equal(blockedMedia.attempts, 0);
 assert.equal(blockedMedia.retryAfterMs, 20_000);
 assert.equal(throttleStatusCalls, 1);
 assert.equal(throttleEventCalls, 0);
 assert.equal(throttleMediaCalls, 0);

 // Once cooldown expires, reads resume; test numeric retryAfter (seconds) on queryEvents
 throttleFixture.advance(20_000);
 throttleMode = 'events429';
 const ev429 = await throttleFixture.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(ev429.ok, false);
 assert.equal(ev429.code, 'provider_throttled');
 assert.equal(ev429.attempts, 1);
 assert.equal(ev429.retryAfterMs, 15_000);

 // Test headers['retry-after'] hint on requestMedia
 throttleFixture.advance(15_000);
 throttleMode = 'mediaHeaderHint';
 const mediaHint = await throttleFixture.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL });
 assert.equal(mediaHint.ok, false);
 assert.equal(mediaHint.code, 'provider_throttled');
 assert.equal(mediaHint.attempts, 1);
 assert.equal(mediaHint.retryAfterMs, 12_000);

 // Concurrent status 429 (30s) + slower events 500 preserves longer 30s throttled cooldown
 throttleFixture.advance(12_000);
 throttleMode = 'concurrent429';
 const concurrentEv = throttleFixture.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 const concurrentSt = await throttleFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(concurrentSt.code, 'provider_throttled');
 assert.equal(concurrentSt.retryAfterMs, 30_000);
 releaseConcurrentEvents();
 const concurrentEvRes = await concurrentEv;
 assert.equal(concurrentEvRes.code, 'provider_unavailable');
 throttleFixture.advance(15_000);
 const stillThrottled = await throttleFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(stillThrottled.code, 'provider_throttled');
 assert.equal(stillThrottled.attempts, 0);
 assert.equal(stillThrottled.retryAfterMs, 15_000);

 // After full 30s cooldown expires, reads succeed again
 throttleFixture.advance(15_000);
 throttleMode = 'ok';
 assert.equal((await throttleFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).ok, true);

 // minPollIntervalMs: 0 skips failure cooldown when no Retry-After hint is provided
 let zeroPollCalls = 0;
 const zeroCooldownHub = createFixture({
  retryPolicy: { maxAttempts: 1, minPollIntervalMs: 0 },
  providers: {
   blink: {
    async getStatus() {
     zeroPollCalls++;
     throw Error('transient');
    }
   }
  }
 }).hub;
 assert.equal((await zeroCooldownHub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).retryAfterMs, 0);
 assert.equal((await zeroCooldownHub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).attempts, 1);
 assert.equal(zeroPollCalls, 2);

 // Malformed provider payloads fail closed
 const badPayloadFixture = createFixture({
  providers: {
   blink: {
    async getStatus() { return 'not-an-object'; },
    async getEvents() { return { not: 'an-array' }; },
    async getMedia() { return { mediaId: 'bad space' }; }
   }
  }
 });
 assert.equal((await badPayloadFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).code, 'provider_unavailable');
 badPayloadFixture.advance(10_000);
 assert.equal((await badPayloadFixture.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).code, 'provider_unavailable');
 badPayloadFixture.advance(10_000);
 assert.equal((await badPayloadFixture.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL })).code, 'provider_unavailable');
});

test('device control requires owner role, explicit approval, idempotency, concurrency safety, and never auto-retries', async () => {
 let releaseControl;
 let controlCalls = 0;
 let shouldFail = false;
 const f = createFixture({
  providers: {
   ring: {
    async control({ deviceId, capability, params, requestId }) {
     controlCalls++;
     f.calls.ring.push(['control', deviceId, capability, params, requestId]);
     if (releaseControl) {
      const wait = releaseControl;
      releaseControl = null;
      await wait;
     }
     if (shouldFail) throw Error('network reset after send');
     return { state: 'siren_on' };
    }
   },
   blink: {
    async control() {
     return {};
    }
   }
  }
 });

 // Blink paired Sync Module arming succeeds with array params and default 'executed' state
 const blinkArm = await f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.CONTROL_ARM,
  params: { armed: true, zones: ['porch', 'driveway'] },
  requestId: 'req-blink-arm',
  approval: { approvalId: 'app-blink', expiresAt: f.now() + 30_000, confirmation: 'approve:req-blink-arm:blink-porch:control.arm' }
 });
 assert.equal(blinkArm.ok, true);
 assert.equal(blinkArm.state, 'executed');

 // Invalid capability / invalid requestId
 assert.equal((await f.hub.controlDevice({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front', capability: CAPABILITIES.STATUS_READ, requestId: 'req-0' })).code, 'invalid_capability');
 assert.equal((await f.hub.controlDevice({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front', capability: CAPABILITIES.CONTROL_SIREN, requestId: 'bad id' })).code, 'invalid_request');

 // Non-owner (parent) denied even if policy allows
 assert.equal((await f.hub.controlDevice({
  subject: 'parent-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: true },
  requestId: 'req-parent'
 })).code, 'authorization_denied');

 // Missing or expired approval denied without touching provider
 assert.equal((await f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: true },
  requestId: 'req-no-approval'
 })).code, 'approval_required');

 assert.equal((await f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: true },
  requestId: 'req-expired',
  approval: { approvalId: 'app-1', expiresAt: f.now() - 1, confirmation: 'approve:req-expired:ring-front:control.siren' }
 })).code, 'approval_required');

 // Wrong confirmation denied
 assert.equal((await f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: true },
  requestId: 'req-bad-confirm',
  approval: { approvalId: 'app-2', expiresAt: f.now() + 30_000, confirmation: 'wrong' }
 })).code, 'approval_denied');
 assert.equal(controlCalls, 0);

 // Blink Mini without Sync Module pairing denied control.arm
 assert.equal((await f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'parents',
  deviceId: 'blink-standalone',
  capability: CAPABILITIES.CONTROL_ARM,
  params: { armed: true },
  requestId: 'req-unpaired',
  approval: { approvalId: 'app-3', expiresAt: f.now() + 30_000, confirmation: 'approve:req-unpaired:blink-standalone:control.arm' }
 })).code, 'device_pairing_required');

 // Concurrent identical requestId executes once; conflicting in-flight requestId is rejected
 let finishControl;
 releaseControl = new Promise(resolve => { finishControl = resolve; });
 const approvalOk = { approvalId: 'app-4', expiresAt: f.now() + 30_000, confirmation: 'approve:req-siren-1:ring-front:control.siren' };
 const c1 = f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: true, durationSec: 15 },
  requestId: 'req-siren-1',
  approval: approvalOk
 });
 const c2 = f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { durationSec: 15, active: true },
  requestId: 'req-siren-1',
  approval: approvalOk
 });
 const cConflict = f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: false },
  requestId: 'req-siren-1',
  approval: approvalOk
 });
 finishControl();
 const [res1, res2, resConflict] = await Promise.all([c1, c2, cConflict]);
 assert.equal(res1.ok, true);
 assert.equal(res1.deduplicated, false);
 assert.equal(res1.state, 'siren_on');
 assert.equal(res2.ok, true);
 assert.equal(res2.deduplicated, true);
 assert.equal(resConflict.ok, false);
 assert.equal(resConflict.code, 'request_id_conflict');
 assert.equal(controlCalls, 1);

 // Completed ledger deduplicates replay and rejects parameter mismatch
 const replay = await f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { durationSec: 15, active: true },
  requestId: 'req-siren-1',
  approval: approvalOk
 });
 assert.equal(replay.ok, true);
 assert.equal(replay.deduplicated, true);
 assert.equal(controlCalls, 1);

 const ledgerConflict = await f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: false },
  requestId: 'req-siren-1',
  approval: approvalOk
 });
 assert.equal(ledgerConflict.ok, false);
 assert.equal(ledgerConflict.code, 'request_id_conflict');

 // Provider failure during control NEVER retries and records control_uncertain
 shouldFail = true;
 const uncertain = await f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_VOLUME,
  params: { level: 5 },
  requestId: 'req-vol-fail',
  approval: { approvalId: 'app-5', expiresAt: f.now() + 30_000, confirmation: 'approve:req-vol-fail:ring-front:control.volume' }
 });
 assert.equal(uncertain.ok, false);
 assert.equal(uncertain.code, 'control_uncertain');
 assert.equal(controlCalls, 2);

 const uncertainReplay = await f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_VOLUME,
  params: { level: 5 },
  requestId: 'req-vol-fail',
  approval: { approvalId: 'app-5', expiresAt: f.now() + 30_000, confirmation: 'approve:req-vol-fail:ring-front:control.volume' }
 });
 assert.equal(uncertainReplay.ok, false);
 assert.equal(uncertainReplay.code, 'control_uncertain');
 assert.equal(uncertainReplay.deduplicated, true);
 assert.equal(controlCalls, 2);

 // Throwing approval verifier fails closed; missing control adapter returns provider_unavailable
 const throwingApproval = createFixture({
  verifyControlApproval: async () => { throw Error('approval backend down'); }
 });
 assert.equal((await throwingApproval.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.CONTROL_ARM,
  params: { armed: true },
  requestId: 'req-throw-app',
  approval: { approvalId: 'app-6', expiresAt: throwingApproval.now() + 30_000, confirmation: 'x' }
 })).code, 'approval_denied');

 const noControlAdapter = createFixture({ providers: { blink: {} } });
 assert.equal((await noControlAdapter.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.CONTROL_ARM,
  params: { armed: true },
  requestId: 'req-no-adapter',
  approval: { approvalId: 'app-7', expiresAt: noControlAdapter.now() + 30_000, confirmation: 'approve:req-no-adapter:blink-porch:control.arm' }
 })).code, 'provider_unavailable');

 // Non-JSON-safe params rejected synchronously before approval/provider
 const circular = {};
 circular.self = circular;
 for (const badParams of [
  null,
  ['array-not-object'],
  new Date(),
  { fn: () => {} },
  { level: Infinity },
  { zones: [Symbol('bad')] },
  circular
 ]) {
  const res = await f.hub.controlDevice({
   subject: 'owner-sub',
   room: 'family',
   deviceId: 'blink-porch',
   capability: CAPABILITIES.CONTROL_ARM,
   params: badParams,
   requestId: 'req-bad-params',
   approval: { approvalId: 'app-bad', expiresAt: f.now() + 30_000, confirmation: 'approve:req-bad-params:blink-porch:control.arm' }
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'invalid_request');
 }

 // Null-prototype plain object params are accepted and immutable
 const nullProtoParams = Object.assign(Object.create(null), { armed: true, note: null });
 const nullProtoRes = await f.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.CONTROL_ARM,
  params: nullProtoParams,
  requestId: 'req-null-proto',
  approval: { approvalId: 'app-np', expiresAt: f.now() + 30_000, confirmation: 'approve:req-null-proto:blink-porch:control.arm' }
 });
 assert.equal(nullProtoRes.ok, true);

 // Mutating params (top-level + nested object/array) while verifyControlApproval is pending
 // cannot alter approved or dispatched parameters, nor desync deduplication fingerprint
 let releaseMutateApproval;
 let approvedParamsSeen;
 let dispatchedParamsSeen;
 const mutateFixture = createFixture({
  verifyControlApproval: async ctx => {
   approvedParamsSeen = ctx.params;
   assert.equal(Object.isFrozen(ctx.params), true);
   assert.equal(Object.isFrozen(ctx.params.nested), true);
   assert.equal(Object.isFrozen(ctx.params.zones), true);
   await releaseMutateApproval;
   return ctx.confirmation === `approve:${ctx.requestId}:${ctx.deviceId}:${ctx.capability}`;
  },
  providers: {
   blink: {
    async control({ params }) {
     dispatchedParamsSeen = params;
     return { state: params.armed ? 'armed' : 'disarmed' };
    }
   }
  }
 });
 let finishMutateApproval;
 releaseMutateApproval = new Promise(resolve => { finishMutateApproval = resolve; });
 const mutableParams = { armed: true, nested: { mode: 'away', extra: null }, zones: ['porch'] };
 const mutatePromise = mutateFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.CONTROL_ARM,
  params: mutableParams,
  requestId: 'req-mutate',
  approval: { approvalId: 'app-mut', expiresAt: mutateFixture.now() + 30_000, confirmation: 'approve:req-mutate:blink-porch:control.arm' }
 });
 // Mutate original caller object and nested structures while verification is pending
 mutableParams.armed = false;
 mutableParams.nested.mode = 'bypass';
 mutableParams.zones.push('garage');
 finishMutateApproval();
 const mutateRes = await mutatePromise;
 assert.equal(mutateRes.ok, true);
 assert.equal(mutateRes.state, 'armed');
 assert.equal(dispatchedParamsSeen, approvedParamsSeen);
 assert.deepEqual(dispatchedParamsSeen, { armed: true, nested: { mode: 'away', extra: null }, zones: ['porch'] });

 // Replay with approved values deduplicates; replay with mutated values conflicts
 const mutateReplayOk = await mutateFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.CONTROL_ARM,
  params: { armed: true, nested: { mode: 'away', extra: null }, zones: ['porch'] },
  requestId: 'req-mutate',
  approval: { approvalId: 'app-mut', expiresAt: mutateFixture.now() + 30_000, confirmation: 'approve:req-mutate:blink-porch:control.arm' }
 });
 assert.equal(mutateReplayOk.ok, true);
 assert.equal(mutateReplayOk.deduplicated, true);
 const mutateReplayConflict = await mutateFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.CONTROL_ARM,
  params: mutableParams,
  requestId: 'req-mutate',
  approval: { approvalId: 'app-mut', expiresAt: mutateFixture.now() + 30_000, confirmation: 'approve:req-mutate:blink-porch:control.arm' }
 });
 assert.equal(mutateReplayConflict.ok, false);
 assert.equal(mutateReplayConflict.code, 'request_id_conflict');

 // Approval expiring while verifyControlApproval is pending is rejected before provider dispatch
 let releaseSlowApproval;
 let slowApprovalEntered;
 const slowApprovalEnteredPromise = new Promise(resolve => { slowApprovalEntered = resolve; });
 let slowDispatchCount = 0;
 const slowApprovalFixture = createFixture({
  verifyControlApproval: async ctx => {
   slowApprovalEntered();
   await releaseSlowApproval;
   return ctx.confirmation === `approve:${ctx.requestId}:${ctx.deviceId}:${ctx.capability}`;
  },
  providers: {
   blink: {
    async control() {
     slowDispatchCount++;
     return { state: 'armed' };
    }
   }
  }
 });
 let finishSlowApproval;
 releaseSlowApproval = new Promise(resolve => { finishSlowApproval = resolve; });
 const mutableApproval = {
  approvalId: 'app-slow',
  expiresAt: slowApprovalFixture.now() + 5_000,
  confirmation: 'approve:req-slow:blink-porch:control.arm'
 };
 const slowPromise = slowApprovalFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.CONTROL_ARM,
  params: { armed: true },
  requestId: 'req-slow',
  approval: mutableApproval
 });
 // Wait until verifyControlApproval is actively pending, then expire the approval
 await slowApprovalEnteredPromise;
 slowApprovalFixture.advance(6_000);
 mutableApproval.expiresAt = slowApprovalFixture.now() + 60_000;
 finishSlowApproval();
 const slowRes = await slowPromise;
 assert.equal(slowRes.ok, false);
 assert.equal(slowRes.code, 'approval_expired');
 assert.equal(slowDispatchCount, 0);

 // 5-minute approval retains completed requestId past dedupeTtlMs (60s) for full approval replay window
 let longApprovalCalls = 0;
 const retentionFixture = createFixture({
  dedupeTtlMs: 60_000,
  providers: {
   ring: {
    async control({ capability }) {
     longApprovalCalls++;
     if (capability === CAPABILITIES.CONTROL_VOLUME) throw Error('timeout after dispatch');
     return { state: 'siren_on' };
    }
   }
  }
 });
 const fiveMinApproval = {
  approvalId: 'app-5min',
  expiresAt: retentionFixture.now() + 300_000,
  confirmation: 'approve:req-5min:ring-front:control.siren'
 };
 const first5m = await retentionFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: true },
  requestId: 'req-5min',
  approval: fiveMinApproval
 });
 assert.equal(first5m.ok, true);
 assert.equal(longApprovalCalls, 1);

 // After 61s (> dedupeTtlMs), replay with the 5-minute approval MUST still deduplicate
 retentionFixture.advance(61_000);
 const replayAt61s = await retentionFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: true },
  requestId: 'req-5min',
  approval: fiveMinApproval
 });
 assert.equal(replayAt61s.ok, true);
 assert.equal(replayAt61s.deduplicated, true);
 assert.equal(longApprovalCalls, 1);

 // After 5-minute approval expires, replaying with the expired approval fails with approval_required
 retentionFixture.advance(240_000);
 const replayAfterExpiry = await retentionFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: true },
  requestId: 'req-5min',
  approval: fiveMinApproval
 });
 assert.equal(replayAfterExpiry.ok, false);
 assert.equal(replayAfterExpiry.code, 'approval_required');
 assert.equal(longApprovalCalls, 1);

 // control_uncertain records are NEVER auto-discarded even after dedupeTtlMs and approval expiry,
 // and require explicit owner reconciliation via reconcileControlRequest
 const uncertainFirst = await retentionFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_VOLUME,
  params: { level: 7 },
  requestId: 'req-uncertain-persist',
  approval: { approvalId: 'app-unc', expiresAt: retentionFixture.now() + 30_000, confirmation: 'approve:req-uncertain-persist:ring-front:control.volume' }
 });
 assert.equal(uncertainFirst.ok, false);
 assert.equal(uncertainFirst.code, 'control_uncertain');
 assert.equal(longApprovalCalls, 2);

 // Advance 10 minutes (past both dedupeTtlMs and approval.expiresAt)
 retentionFixture.advance(600_000);
 // Trigger another control call so pruneMap runs over controlLedger
 const unrelatedAfter = await retentionFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: false },
  requestId: 'req-unrelated',
  approval: { approvalId: 'app-unrel', expiresAt: retentionFixture.now() + 30_000, confirmation: 'approve:req-unrelated:ring-front:control.siren' }
 });
 assert.equal(unrelatedAfter.ok, true);
 assert.equal(longApprovalCalls, 3);

 // Replaying the uncertain requestId (even with a brand new approval) still returns control_uncertain
 const uncertainStillBlocked = await retentionFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_VOLUME,
  params: { level: 7 },
  requestId: 'req-uncertain-persist',
  approval: { approvalId: 'app-unc-new', expiresAt: retentionFixture.now() + 30_000, confirmation: 'approve:req-uncertain-persist:ring-front:control.volume' }
 });
 assert.equal(uncertainStillBlocked.ok, false);
 assert.equal(uncertainStillBlocked.code, 'control_uncertain');
 assert.equal(uncertainStillBlocked.deduplicated, true);
 assert.equal(longApprovalCalls, 3);

 // reconcileControlRequest validates inputs, owner/room/device auth, and uncertain ledger state
 assert.equal((await retentionFixture.hub.reconcileControlRequest()).code, 'invalid_request');
 assert.equal((await retentionFixture.hub.reconcileControlRequest({
  subject: 'owner-sub', room: 'family', deviceId: 'ring-front', requestId: 'req-uncertain-persist', verifiedState: '   '
 })).code, 'invalid_request');
 assert.equal((await retentionFixture.hub.reconcileControlRequest({
  subject: 'unknown-sub', room: 'family', deviceId: 'ring-front', requestId: 'req-uncertain-persist', verifiedState: 'level_7'
 })).code, 'authorization_denied');
 assert.equal((await retentionFixture.hub.reconcileControlRequest({
  subject: 'child-sub', room: 'parents', deviceId: 'ring-subscribed', requestId: 'req-uncertain-persist', verifiedState: 'level_7'
 })).code, 'authorization_denied');
 assert.equal((await retentionFixture.hub.reconcileControlRequest({
  subject: 'parent-sub', room: 'family', deviceId: 'ring-front', requestId: 'req-uncertain-persist', verifiedState: 'level_7'
 })).code, 'authorization_denied');
 assert.equal((await retentionFixture.hub.reconcileControlRequest({
  subject: 'owner-sub', room: 'parents', deviceId: 'ring-front', requestId: 'req-uncertain-persist', verifiedState: 'level_7'
 })).code, 'authorization_denied');
 assert.equal((await retentionFixture.hub.reconcileControlRequest({
  subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', requestId: 'req-uncertain-persist', verifiedState: 'level_7'
 })).code, 'reconcile_not_found');
 assert.equal((await retentionFixture.hub.reconcileControlRequest({
  subject: 'owner-sub', room: 'family', deviceId: 'ring-front', requestId: 'req-unrelated', verifiedState: 'siren_off'
 })).code, 'reconcile_not_found');
 assert.equal((await retentionFixture.hub.reconcileControlRequest({
  subject: 'owner-sub', room: 'family', deviceId: 'ring-front', requestId: 'req-missing', verifiedState: 'level_7'
 })).code, 'reconcile_not_found');

 const brokenReconcileMember = createFixture({ resolveMember: async () => { throw Error('id down'); } });
 assert.equal((await brokenReconcileMember.hub.reconcileControlRequest({
  subject: 'owner-sub', room: 'family', deviceId: 'ring-front', requestId: 'req-1', verifiedState: 'ok'
 })).code, 'authorization_unavailable');
 const brokenReconcileDevice = createFixture({ resolveDevice: async () => { throw Error('reg down'); } });
 assert.equal((await brokenReconcileDevice.hub.reconcileControlRequest({
  subject: 'owner-sub', room: 'family', deviceId: 'ring-front', requestId: 'req-1', verifiedState: 'ok'
 })).code, 'device_unavailable');

 // Owner explicitly reconciles the uncertain outcome
 const reconciled = await retentionFixture.hub.reconcileControlRequest({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  requestId: 'req-uncertain-persist',
  verifiedState: 'volume_7_verified'
 });
 assert.equal(reconciled.ok, true);
 assert.equal(reconciled.reconciled, true);
 assert.equal(reconciled.state, 'volume_7_verified');
 assert.equal(reconciled.deduplicated, false);

 // Reconciling the same requestId again is rejected (no longer uncertain)
 assert.equal((await retentionFixture.hub.reconcileControlRequest({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  requestId: 'req-uncertain-persist',
  verifiedState: 'volume_7_verified'
 })).code, 'reconcile_not_found');

 // Replaying the reconciled requestId within retention window returns deduplicated reconciled result without re-dispatch
 const afterReconcileReplay = await retentionFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_VOLUME,
  params: { level: 7 },
  requestId: 'req-uncertain-persist',
  approval: { approvalId: 'app-unc-new2', expiresAt: retentionFixture.now() + 30_000, confirmation: 'approve:req-uncertain-persist:ring-front:control.volume' }
 });
 assert.equal(afterReconcileReplay.ok, true);
 assert.equal(afterReconcileReplay.reconciled, true);
 assert.equal(afterReconcileReplay.deduplicated, true);
 assert.equal(longApprovalCalls, 3);

 // Once retention window elapses after reconciliation, the entry expires and is pruned cleanly
 retentionFixture.advance(65_000);
 const afterReconcileExpired = await retentionFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_VOLUME,
  params: { level: 7 },
  requestId: 'req-uncertain-persist',
  approval: { approvalId: 'app-unc-expired', expiresAt: retentionFixture.now() - 1, confirmation: 'approve:req-uncertain-persist:ring-front:control.volume' }
 });
 assert.equal(afterReconcileExpired.ok, false);
 assert.equal(afterReconcileExpired.code, 'approval_required');
});

test('camera media stays private and is blocked from AI without single-use per-item consent', async () => {
 const defaultHub = createFixture();

 // Invalid media capability
 assert.equal((await defaultHub.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.STATUS_READ })).code, 'invalid_capability');

 // Unsupported capabilities denied: Blink live view, Ring two-way audio, Ring recording without subscription
 const blinkLive = await defaultHub.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_LIVE_VIEW });
 assert.equal(blinkLive.ok, false);
 assert.equal(blinkLive.reason, 'blink_live_view_unsupported');

 const ringAudio = await defaultHub.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front', capability: CAPABILITIES.MEDIA_TWO_WAY_AUDIO });
 assert.equal(ringAudio.ok, false);
 assert.equal(ringAudio.reason, 'ring_two_way_audio_unsupported');

 const ringNoSub = await defaultHub.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front', capability: CAPABILITIES.MEDIA_RECORDING_PLAYBACK });
 assert.equal(ringNoSub.ok, false);
 assert.equal(ringNoSub.code, 'subscription_required');

 // Ring recording playback with active subscription returns private handle marked aiShareable: false
 const ringWithSub = await defaultHub.hub.requestMedia({ subject: 'owner-sub', room: 'parents', deviceId: 'ring-subscribed', capability: CAPABILITIES.MEDIA_RECORDING_PLAYBACK });
 assert.equal(ringWithSub.ok, true);
 assert.equal(ringWithSub.privateOnly, true);
 assert.equal(ringWithSub.aiShareable, false);

 // AI media transfer is blocked by default when aiMediaSharingEnabled is false
 const blockedByDefault = await defaultHub.hub.prepareMediaForAi({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.MEDIA_STILL,
  mediaId: 'blink-still-1',
  purpose: 'Check if a delivery box is on the porch',
  aiProvider: 'assistant-a',
  consent: {
   consentId: 'c-1',
   deviceId: 'blink-porch',
   mediaId: 'blink-still-1',
   purpose: 'Check if a delivery box is on the porch',
   aiProvider: 'assistant-a',
   singleUse: true,
   expiresAt: defaultHub.now() + 60_000,
   confirmation: 'consent:c-1:blink-still-1:assistant-a'
  }
 });
 assert.equal(blockedByDefault.ok, false);
 assert.equal(blockedByDefault.code, 'ai_media_blocked');

 // Enable AI media consent flow and verify strict per-use, single-use, non-replayable consent
 let releaseConsent;
 const aiFixture = createFixture({
  aiMediaSharingEnabled: true,
  verifyAiMediaConsent: async ctx => {
   if (releaseConsent) {
    const w = releaseConsent;
    releaseConsent = null;
    await w;
   }
   if (ctx.confirmation === 'throw') throw Error('consent store unavailable');
   return ctx.confirmation === `consent:${ctx.consentId}:${ctx.mediaId}:${ctx.aiProvider}`;
  }
 });

 // Invalid request shapes and authorization failure on AI media path
 assert.equal((await aiFixture.hub.prepareMediaForAi({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.STATUS_READ, mediaId: 'm1', purpose: 'x', aiProvider: 'p' })).code, 'invalid_request');
 assert.equal((await aiFixture.hub.prepareMediaForAi({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL, mediaId: 'm1', purpose: '   ', aiProvider: 'p' })).code, 'invalid_request');
 assert.equal((await aiFixture.hub.prepareMediaForAi({ subject: 'child-sub', room: 'parents', deviceId: 'ring-subscribed', capability: CAPABILITIES.MEDIA_STILL, mediaId: 'm1', purpose: 'Check', aiProvider: 'p' })).code, 'authorization_denied');

 // Missing or mismatched or expired or non-singleUse consent denied
 assert.equal((await aiFixture.hub.prepareMediaForAi({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.MEDIA_STILL,
  mediaId: 'blink-still-1',
  purpose: 'Check porch',
  aiProvider: 'assistant-a',
  consent: {
   consentId: 'c-bad',
   deviceId: 'blink-porch',
   mediaId: 'other-media',
   purpose: 'Check porch',
   aiProvider: 'assistant-a',
   singleUse: true,
   expiresAt: aiFixture.now() + 60_000
  }
 })).code, 'ai_media_consent_required');

 // Verifier throwing fails closed
 assert.equal((await aiFixture.hub.prepareMediaForAi({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.MEDIA_STILL,
  mediaId: 'blink-still-1',
  purpose: 'Check porch',
  aiProvider: 'assistant-a',
  consent: {
   consentId: 'c-throw',
   deviceId: 'blink-porch',
   mediaId: 'blink-still-1',
   purpose: 'Check porch',
   aiProvider: 'assistant-a',
   singleUse: true,
   expiresAt: aiFixture.now() + 60_000,
   confirmation: 'throw'
  }
 })).code, 'ai_media_consent_denied');

 // Concurrent reuse of same single-use consentId allows at most one call
 let finishConsent;
 releaseConsent = new Promise(resolve => { finishConsent = resolve; });
 const validReq = {
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.MEDIA_STILL,
  mediaId: 'blink-still-1',
  purpose: 'Check porch',
  aiProvider: 'assistant-a',
  consent: {
   consentId: 'c-once-1',
   deviceId: 'blink-porch',
   mediaId: 'blink-still-1',
   purpose: 'Check porch',
   aiProvider: 'assistant-a',
   singleUse: true,
   expiresAt: aiFixture.now() + 60_000,
   confirmation: 'consent:c-once-1:blink-still-1:assistant-a'
  }
 };
 const a1 = aiFixture.hub.prepareMediaForAi(validReq);
 const a2 = aiFixture.hub.prepareMediaForAi(validReq);
 finishConsent();
 const [ar1, ar2] = await Promise.all([a1, a2]);
 assert.equal(ar1.ok, true);
 assert.equal(ar1.singleUseConsumed, true);
 assert.equal(ar2.ok, false);
 assert.equal(ar2.code, 'consent_replayed');

 // Sequential replay is also rejected
 const replay = await aiFixture.hub.prepareMediaForAi(validReq);
 assert.equal(replay.ok, false);
 assert.equal(replay.code, 'consent_replayed');

 // Consent expiring while verifyAiMediaConsent is pending is rejected before authorizing AI share
 let finishSlowConsent;
 let slowConsentEntered;
 const slowConsentEnteredPromise = new Promise(resolve => { slowConsentEntered = resolve; });
 const slowConsentFixture = createFixture({
  aiMediaSharingEnabled: true,
  verifyAiMediaConsent: async ctx => {
   slowConsentEntered();
   await releaseSlowConsent;
   return ctx.confirmation === `consent:${ctx.consentId}:${ctx.mediaId}:${ctx.aiProvider}`;
  }
 });
 const releaseSlowConsent = new Promise(resolve => { finishSlowConsent = resolve; });
 const mutableConsent = {
  consentId: 'c-slow-expire',
  deviceId: 'blink-porch',
  mediaId: 'blink-still-1',
  purpose: 'Check porch',
  aiProvider: 'assistant-a',
  singleUse: true,
  expiresAt: slowConsentFixture.now() + 5_000,
  confirmation: 'consent:c-slow-expire:blink-still-1:assistant-a'
 };
 const slowConsentPromise = slowConsentFixture.hub.prepareMediaForAi({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.MEDIA_STILL,
  mediaId: 'blink-still-1',
  purpose: 'Check porch',
  aiProvider: 'assistant-a',
  consent: mutableConsent
 });
 // Wait until verifyAiMediaConsent is actively pending, then expire the consent
 await slowConsentEnteredPromise;
 slowConsentFixture.advance(6_000);
 mutableConsent.expiresAt = slowConsentFixture.now() + 60_000;
 finishSlowConsent();
 const slowConsentRes = await slowConsentPromise;
 assert.equal(slowConsentRes.ok, false);
 assert.equal(slowConsentRes.code, 'consent_expired');
});

test('audit entries strip secrets and camera media and audit sink failures never break operations', async () => {
 const sanitized = sanitizeAuditEntry({
  actorId: 'cyrus',
  action: 'media.still',
  token: 'secret-token',
  authorization: 'Bearer topsecret',
  cookie: 'session=abc',
  mediaBytes: 'raw',
  imageBase64: 'data:image/jpeg;base64,AAAA',
  signedUrl: 'https://private.example/clip.mp4',
  streamUrl: 'https://private.example/live',
  note: 'failed with Bearer abc123 and https://cam.example/shot.jpg and data:image/png;base64,iVBORw==',
  nested: { ignored: true },
  ok: true,
  attempts: 1
 });
 assert.deepEqual(Object.keys(sanitized).sort(), ['action', 'actorId', 'attempts', 'note', 'ok']);
 assert.doesNotMatch(sanitized.note, /abc123|cam\.example|iVBORw/);
 assert.deepEqual(sanitizeAuditEntry(null), {});

 // Sync throwing and async rejecting audit sinks do not disrupt reads
 const syncThrowFixture = createFixture({
  audit: () => { throw Error('sink unavailable'); }
 });
 assert.equal((await syncThrowFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).ok, true);
 assert.equal(syncThrowFixture.calls.blink.length, 1);

 const asyncRejectFixture = createFixture({
  audit: async () => { throw Error('async sink down'); }
 });
 assert.equal((await asyncRejectFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' })).ok, true);

 // Verify recorded fixture audits contain no sensitive keys or URLs
 const f = createFixture();
 await f.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL });
 assert.ok(f.audits.length > 0);
 for (const entry of f.audits) {
  const serialized = JSON.stringify(entry);
  assert.doesNotMatch(serialized, /bearer|https?:\/\/|data:image|mediaId|token|secret/i);
 }
});

test('review regressions: own-property lookups, HTTP-date Retry-After, boolean online, immutable device snapshot, reconcile policy, and consent release on failure', async () => {
 // 1. Own-property lookup blocks prototype keys like toString / constructor without throwing
 assert.equal(evaluateCapability({ provider: 'toString', capability: CAPABILITIES.STATUS_READ }).code, 'provider_unsupported');
 assert.equal(evaluateCapability({ provider: PROVIDERS.BLINK, route: 'constructor', capability: CAPABILITIES.STATUS_READ }).code, 'route_unsupported');
 assert.equal(evaluateCapability({ provider: PROVIDERS.BLINK, route: ROUTES.HOME_ASSISTANT, capability: 'valueOf' }).code, 'capability_unsupported');
 const protoRouteFixture = createFixture({
  resolveDevice: async () => ({
   id: 'bad-route-dev',
   provider: PROVIDERS.BLINK,
   route: 'toString',
   room: 'family',
   approvedCapabilities: [CAPABILITIES.STATUS_READ]
  })
 });
 assert.equal((await protoRouteFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'bad-route-dev' })).code, 'route_unsupported');

 // 2. Retry-After HTTP-date header is honored on 429 and 503 (no immediate retry) and supports Headers.get
 let httpDateCalls = 0;
 let httpDateErr;
 const dateFixture = createFixture({
  providers: {
   ring: {
    async getStatus() {
     httpDateCalls++;
     throw httpDateErr;
    }
   }
  }
 });
 const futureDate = new Date(dateFixture.now() + 45_000).toUTCString();
 httpDateErr = { status: 429, headers: new Headers({ 'Retry-After': futureDate }) };
 const r429 = await dateFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(r429.ok, false);
 assert.equal(r429.code, 'provider_throttled');
 assert.equal(r429.attempts, 1);
 assert.equal(r429.retryAfterMs, 45_000);
 dateFixture.advance(20_000);
 const stillThrottled = await dateFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(stillThrottled.code, 'provider_throttled');
 assert.equal(stillThrottled.attempts, 0);
 assert.equal(stillThrottled.retryAfterMs, 25_000);

 // 503 with future HTTP-date does not retry immediately
 dateFixture.advance(30_000);
 const futureDate2 = new Date(dateFixture.now() + 25_000).toUTCString();
 httpDateErr = { status: 503, headers: { 'Retry-After': futureDate2 } };
 const r503Date = await dateFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(r503Date.ok, false);
 assert.equal(r503Date.code, 'provider_throttled');
 assert.equal(r503Date.attempts, 1);
 assert.equal(r503Date.retryAfterMs, 25_000);
 assert.equal(httpDateCalls, 2);

 // Blank or past HTTP-date is treated as no throttling hint
 dateFixture.advance(30_000);
 httpDateErr = { status: 503, headers: { 'retry-after': '   ' } };
 const rBlank = await dateFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(rBlank.code, 'provider_unavailable');
 assert.equal(rBlank.attempts, 2);

 // 3. Non-boolean online values are preserved as null instead of coerced
 let rawOnlineValue = 'false';
 const onlineFixture = createFixture({
  retryPolicy: { maxAttempts: 1, minPollIntervalMs: 0 },
  providers: {
   blink: {
    async getStatus() {
     return { online: rawOnlineValue, observedAt: onlineFixture.now() - 1_000 };
    }
   }
  }
 });
 assert.equal((await onlineFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).status.online, null);
 rawOnlineValue = 'offline';
 assert.equal((await onlineFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).status.online, null);
 rawOnlineValue = undefined;
 assert.equal((await onlineFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).status.online, null);
 rawOnlineValue = false;
 assert.equal((await onlineFixture.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).status.online, false);

 // 4. Mutating resolver's device object while approval waits cannot redirect dispatch
 const mutableDevice = {
  id: 'ring-front',
  provider: PROVIDERS.RING,
  route: ROUTES.HOME_ASSISTANT,
  room: 'family',
  entityDomains: { [CAPABILITIES.CONTROL_SIREN]: 'siren' },
  approvedCapabilities: [CAPABILITIES.CONTROL_SIREN]
 };
 let approvalReady;
 const approvalReadyPromise = new Promise(r => { approvalReady = r; });
 let finishApproval;
 const approvalWait = new Promise(r => { finishApproval = r; });
 const dispatchedTo = [];
 const immutDevFixture = createFixture({
  resolveDevice: async () => mutableDevice,
  verifyControlApproval: async ctx => {
   approvalReady();
   await approvalWait;
   return ctx.provider === PROVIDERS.RING && ctx.room === 'family';
  },
  providers: {
   ring: {
    async control({ device }) {
     dispatchedTo.push({ adapter: 'ring', provider: device.provider, room: device.room });
     return { state: 'siren_on' };
    }
   },
   blink: {
    async control({ device }) {
     dispatchedTo.push({ adapter: 'blink', provider: device.provider, room: device.room });
     return { state: 'hijacked' };
    }
   }
  }
 });
 const ctrlPromise = immutDevFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: true },
  requestId: 'req-immut-dev',
  approval: { approvalId: 'app-immut-dev', expiresAt: immutDevFixture.now() + 30_000, confirmation: 'ok' }
 });
 await approvalReadyPromise;
 mutableDevice.provider = PROVIDERS.BLINK;
 mutableDevice.room = 'parents';
 mutableDevice.approvedCapabilities.length = 0;
 finishApproval();
 const ctrlRes = await ctrlPromise;
 assert.equal(ctrlRes.ok, true);
 assert.equal(ctrlRes.provider, PROVIDERS.RING);
 assert.deepEqual(dispatchedTo, [{ adapter: 'ring', provider: PROVIDERS.RING, room: 'family' }]);

 // 5. reconcileControlRequest enforces resolvePolicy and leaves uncertain record untouched on denial or throw
 let allowPolicy = true;
 const reconcilePolicyFixture = createFixture({
  resolvePolicy: async () => {
   if (allowPolicy === 'throw') throw Error('policy down');
   return allowPolicy;
  },
  providers: {
   ring: {
    async control() { throw Error('uncertain'); }
   }
  }
 });
 const unc = await reconcilePolicyFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: true },
  requestId: 'req-rec-policy',
  approval: { approvalId: 'app-rec-pol', expiresAt: reconcilePolicyFixture.now() + 30_000, confirmation: 'approve:req-rec-policy:ring-front:control.siren' }
 });
 assert.equal(unc.code, 'control_uncertain');

 allowPolicy = false;
 assert.equal((await reconcilePolicyFixture.hub.reconcileControlRequest({
  subject: 'owner-sub', room: 'family', deviceId: 'ring-front', requestId: 'req-rec-policy', verifiedState: 'siren_off'
 })).code, 'authorization_denied');

 allowPolicy = 'throw';
 assert.equal((await reconcilePolicyFixture.hub.reconcileControlRequest({
  subject: 'owner-sub', room: 'family', deviceId: 'ring-front', requestId: 'req-rec-policy', verifiedState: 'siren_off'
 })).code, 'authorization_denied');

 // Uncertain record was left untouched and succeeds once policy allows again
 allowPolicy = true;
 const recOk = await reconcilePolicyFixture.hub.reconcileControlRequest({
  subject: 'owner-sub', room: 'family', deviceId: 'ring-front', requestId: 'req-rec-policy', verifiedState: 'siren_off'
 });
 assert.equal(recOk.ok, true);
 assert.equal(recOk.reconciled, true);

 // 6. Failed or throwing verifyAiMediaConsent releases reservation so a valid retry succeeds, while success consumes it permanently
 let failMode = 'throw';
 const consentRetryFixture = createFixture({
  aiMediaSharingEnabled: true,
  verifyAiMediaConsent: async ctx => {
   if (failMode === 'throw') throw Error('transient verifier failure');
   if (failMode === 'false') return false;
   return ctx.confirmation === `consent:${ctx.consentId}:${ctx.mediaId}:${ctx.aiProvider}`;
  }
 });
 const consentReq = {
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'blink-porch',
  capability: CAPABILITIES.MEDIA_STILL,
  mediaId: 'blink-still-1',
  purpose: 'Check porch',
  aiProvider: 'assistant-a',
  consent: {
   consentId: 'c-retryable',
   deviceId: 'blink-porch',
   mediaId: 'blink-still-1',
   purpose: 'Check porch',
   aiProvider: 'assistant-a',
   singleUse: true,
   expiresAt: consentRetryFixture.now() + 60_000,
   confirmation: 'consent:c-retryable:blink-still-1:assistant-a'
  }
 };
 assert.equal((await consentRetryFixture.hub.prepareMediaForAi(consentReq)).code, 'ai_media_consent_denied');
 failMode = 'false';
 assert.equal((await consentRetryFixture.hub.prepareMediaForAi(consentReq)).code, 'ai_media_consent_denied');
 failMode = 'ok';
 const consentOk = await consentRetryFixture.hub.prepareMediaForAi(consentReq);
 assert.equal(consentOk.ok, true);
 assert.equal(consentOk.singleUseConsumed, true);
 assert.equal((await consentRetryFixture.hub.prepareMediaForAi(consentReq)).code, 'consent_replayed');

 // 7. Mutating resolver's member object across awaits cannot escalate controlDevice or split reconcileControlRequest identity
 const sharedParent = { id: 'parent-1', role: 'parent' };
 let mutatedControlCalls = 0;
 let policyMemberDuringControl = null;
 const immutMemberControlFixture = createFixture({
  resolveMember: async () => sharedParent,
  resolvePolicy: async ctx => {
   policyMemberDuringControl = { id: ctx.member.id, role: ctx.member.role };
   sharedParent.id = 'owner-1';
   sharedParent.role = 'owner';
   return true;
  },
  providers: {
   ring: {
    async control() {
     mutatedControlCalls++;
     return { state: 'siren_on' };
    }
   }
  }
 });
 const escalatedCtrl = await immutMemberControlFixture.hub.controlDevice({
  subject: 'parent-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: true },
  requestId: 'req-escalate-member',
  approval: { approvalId: 'app-esc', expiresAt: immutMemberControlFixture.now() + 30_000, confirmation: 'approve:req-escalate-member:ring-front:control.siren' }
 });
 assert.equal(escalatedCtrl.ok, false);
 assert.equal(escalatedCtrl.code, 'authorization_denied');
 assert.equal(mutatedControlCalls, 0);
 assert.deepEqual(policyMemberDuringControl, { id: 'parent-1', role: 'parent' });

 const sharedOwner = { id: 'owner-1', role: 'owner' };
 let policyMemberDuringReconcile = null;
 const immutMemberReconcileFixture = createFixture({
  resolveMember: async () => sharedOwner,
  resolveDevice: async id => {
   const dev = {
    id,
    provider: PROVIDERS.RING,
    route: ROUTES.HOME_ASSISTANT,
    room: 'family',
    entityDomains: { [CAPABILITIES.CONTROL_SIREN]: 'siren' },
    approvedCapabilities: [CAPABILITIES.CONTROL_SIREN]
   };
   if (sharedOwner.mutateOnDevice) {
    sharedOwner.id = 'other-member';
    sharedOwner.role = 'parent';
   }
   return dev;
  },
  resolvePolicy: async ctx => {
   policyMemberDuringReconcile = { id: ctx.member.id, role: ctx.member.role };
   return true;
  },
  providers: {
   ring: {
    async control() { throw Error('uncertain'); }
   }
  }
 });
 const uncForImmut = await immutMemberReconcileFixture.hub.controlDevice({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  capability: CAPABILITIES.CONTROL_SIREN,
  params: { active: true },
  requestId: 'req-rec-immut-member',
  approval: { approvalId: 'app-rec-immut', expiresAt: immutMemberReconcileFixture.now() + 30_000, confirmation: 'approve:req-rec-immut-member:ring-front:control.siren' }
 });
 assert.equal(uncForImmut.code, 'control_uncertain');
 sharedOwner.mutateOnDevice = true;
 const recImmutOk = await immutMemberReconcileFixture.hub.reconcileControlRequest({
  subject: 'owner-sub',
  room: 'family',
  deviceId: 'ring-front',
  requestId: 'req-rec-immut-member',
  verifiedState: 'siren_off'
 });
 assert.equal(recImmutOk.ok, true);
 assert.deepEqual(policyMemberDuringReconcile, { id: 'owner-1', role: 'owner' });
});
