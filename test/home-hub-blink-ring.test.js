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

 // Ring HA 2026.11+: live view allowed without two-way audio; recording playback subscription-gated; legacy entity domains rejected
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

 // Official partner API route denied at runtime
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

test('stale polled data, Blink poll throttling, and concurrent status coalescing', async () => {
 let observedOffset = 15_000;
 let releaseSlowCall;
 let slowOnce = true;
 const f = createFixture({
  providers: {
   blink: {
    async getStatus({ deviceId }) {
     f.calls.blink.push(['getStatus', deviceId]);
     if (slowOnce) {
      slowOnce = false;
      await new Promise(resolve => { releaseSlowCall = resolve; });
     }
     return { online: true, armed: true, batteryPercent: 80, wifiRssi: -60, observedAt: f.now() - observedOffset };
    }
   }
  }
 });

 // Two concurrent status reads coalesce into a single Blink cloud poll
 const p1 = f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 const p2 = f.hub.queryStatus({ subject: 'parent-sub', room: 'family', deviceId: 'blink-porch' });
 await new Promise(r => setImmediate(r));
 releaseSlowCall();
 const [r1, r2] = await Promise.all([p1, p2]);
 assert.equal(r1.ok, true);
 assert.equal(r2.ok, true);
 assert.equal(r1.freshness, 'fresh');
 assert.equal(r1.stale, false);
 assert.equal(r1.cloudDependent, true);
 assert.equal(r1.polled, true);
 assert.equal(f.calls.blink.length, 1);

 // Within minPollIntervalMs (10s), cached snapshot is returned without re-polling Blink
 f.advance(5_000);
 const cached = await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' });
 assert.equal(cached.ok, true);
 assert.equal(cached.cached, true);
 assert.equal(cached.attempts, 0);
 assert.equal(f.calls.blink.length, 1);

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
});

test('unavailable providers, bounded transient retries, non-retryable auth errors, and event deduplication', async () => {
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

 // Transient 503 & explicit retryable errors retry; non-retryable 401 & string throws do NOT retry
 let statusAttempts = 0;
 let eventAttempts = 0;
 let blinkRetryAttempts = 0;
 const f = createFixture({
  providers: {
   blink: {
    async getStatus() {
     blinkRetryAttempts++;
     if (blinkRetryAttempts === 1) throw { retryable: true, message: 'rate limited' };
     throw 'non-object-failure';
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
      err.retryable = false;
      throw err;
     }
     return [
      { eventId: 'evt-1', type: 'ding', occurredAt: f.now() - 2_000, entityDomain: 'event' },
      { type: 'motion', occurredAt: f.now() - 1_000, entityDomain: 'event' },
      { eventId: 'legacy-1', type: 'motion', occurredAt: f.now() - 1_000, entityDomain: 'binary_sensor' },
      null
     ];
    },
    async getMedia() {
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

 const statusRes = await f.hub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(statusRes.ok, true);
 assert.equal(statusRes.attempts, 2);

 // 401 does not retry (attempts === 1)
 const authFail = await f.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(authFail.ok, false);
 assert.equal(authFail.code, 'provider_unavailable');
 assert.equal(authFail.attempts, 1);

 // AbortError exhausts maxAttempts (2)
 const mediaFail = await f.hub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front', capability: CAPABILITIES.MEDIA_LIVE_VIEW });
 assert.equal(mediaFail.ok, false);
 assert.equal(mediaFail.code, 'provider_unavailable');
 assert.equal(mediaFail.attempts, 2);

 // Event polling filters legacy binary_sensor and deduplicates repeated events across polls
 const poll1 = await f.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(poll1.ok, true);
 assert.equal(poll1.events.length, 2);
 assert.equal(poll1.deduplicatedCount, 0);
 assert.deepEqual(poll1.events.map(e => e.type), ['ding', 'motion']);

 const poll2 = await f.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(poll2.ok, true);
 assert.equal(poll2.events.length, 0);
 assert.equal(poll2.deduplicatedCount, 2);

 // After dedupeTtlMs elapses, events can be observed again if emitted anew
 f.advance(65_000);
 const poll3 = await f.hub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'ring-front' });
 assert.equal(poll3.ok, true);
 assert.equal(poll3.events.length, 2);

 // Malformed provider payloads fail closed
 const badPayloadHub = createFixture({
  providers: {
   blink: {
    async getStatus() { return 'not-an-object'; },
    async getEvents() { return { not: 'an-array' }; },
    async getMedia() { return { mediaId: 'bad space' }; }
   }
  }
 }).hub;
 assert.equal((await badPayloadHub.queryStatus({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).code, 'provider_unavailable');
 assert.equal((await badPayloadHub.queryEvents({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch' })).code, 'provider_unavailable');
 assert.equal((await badPayloadHub.requestMedia({ subject: 'owner-sub', room: 'family', deviceId: 'blink-porch', capability: CAPABILITIES.MEDIA_STILL })).code, 'provider_unavailable');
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
