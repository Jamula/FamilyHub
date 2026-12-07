import test from 'node:test';
import assert from 'node:assert/strict';
import {
 AMCREST_CAPABILITIES,
 AMCREST_ROOMS,
 AMCREST_STREAM_PROTOCOLS,
 AMCREST_TRANSPORTS,
 allowCameraRoom,
 createAmcrestLocalHub,
 validateLocalEndpoint
} from '../src/home-hub/amcrest.js';

const BASE_TIME = 1_764_000_000_000;

function baseDevices() {
 return [
  {
   id: 'front-porch',
   label: 'Front Porch',
   room: 'family',
   transport: 'home-assistant',
   endpoint: 'http://homeassistant.local:8123/api/amcrest/front-porch',
   model: 'IP8M-T2599EW',
   firmware: 'V2.800.00AC000.0.R',
   capabilities: [
    AMCREST_CAPABILITIES.STATUS,
    AMCREST_CAPABILITIES.EVENTS,
    AMCREST_CAPABILITIES.SNAPSHOT,
    AMCREST_CAPABILITIES.LIVE_STREAM
   ],
   streamProtocols: ['rtsp', 'onvif'],
   mjpegSupported: false
  },
  {
   id: 'garage-onvif',
   label: 'Garage ONVIF',
   room: 'parents',
   transport: 'onvif',
   endpoint: 'http://192.168.1.42:80/onvif/device_service',
   model: 'IP4M-1041W',
   firmware: 'V2.620.00AC001.0.R',
   capabilities: [
    AMCREST_CAPABILITIES.STATUS,
    AMCREST_CAPABILITIES.EVENTS,
    AMCREST_CAPABILITIES.LIVE_STREAM
   ],
   streamProtocols: ['mjpeg'],
   mjpegSupported: true
  },
  {
   id: 'driveway-rtsp',
   label: 'Driveway RTSP',
   room: 'owner',
   transport: 'rtsp',
   endpoint: 'rtsp://10.0.0.55:554/cam/realmonitor',
   capabilities: [AMCREST_CAPABILITIES.STATUS, AMCREST_CAPABILITIES.LIVE_STREAM],
   streamProtocols: []
  }
 ];
}

function createFixture(overrides = {}) {
 let clock = BASE_TIME;
 const audits = [];
 const approvedDevices = new Set(['front-porch', 'garage-onvif', 'driveway-rtsp']);
 const memberSessions = new Map([
  ['owner-sess', { id: 'owner-1', role: 'owner' }],
  ['parent-sess', { id: 'parent-1', role: 'parent' }],
  ['child-sess', { id: 'child-1', role: 'child' }]
 ]);
 const grants = new Set([
  'owner-1:front-porch:status',
  'owner-1:front-porch:events',
  'owner-1:front-porch:snapshot',
  'owner-1:front-porch:live_stream',
  'owner-1:garage-onvif:status',
  'owner-1:garage-onvif:events',
  'owner-1:garage-onvif:snapshot',
  'owner-1:garage-onvif:live_stream',
  'owner-1:driveway-rtsp:status',
  'owner-1:driveway-rtsp:live_stream',
  'parent-1:front-porch:status',
  'parent-1:front-porch:events',
  'parent-1:garage-onvif:status',
  'parent-1:garage-onvif:live_stream',
  'child-1:front-porch:status',
  'child-1:front-porch:events'
 ]);
 const calls = { status: 0, events: 0, snapshot: 0, stream: 0 };
 const transport = {
  async getStatus(ctx) {
   calls.status++;
   return { online: true, model: ctx.model, firmware: ctx.firmware, observedAt: clock };
  },
  async getEvents() {
   calls.events++;
   return [
    { eventId: 'evt-1', type: 'motion_detected', occurredAt: clock - 5000, zone: 'porch' }
   ];
  },
  async captureSnapshot() {
   calls.snapshot++;
   return {
    mediaId: 'snap-1',
    contentType: 'image/jpeg',
    byteLength: 24576,
    capturedAt: clock,
    localUrl: 'http://homeassistant.local:8123/local/snap-1.jpg'
   };
  },
  async openLiveStream(_ctx, { protocol }) {
   calls.stream++;
   return {
    streamId: 'stream-1',
    expiresAt: clock + 30000,
    localUrl: protocol === 'rtsp'
     ? 'rtsp://192.168.1.40:554/cam/realmonitor'
     : 'http://192.168.1.42:80/onvif/stream'
   };
  },
  ...overrides.transport
 };
 const hub = createAmcrestLocalHub({
  enabled: true,
  devices: overrides.devices ?? baseDevices(),
  resolveMember: overrides.resolveMember ?? (async s => memberSessions.get(s) ?? null),
  authorizeAccess: overrides.authorizeAccess ?? (async ({ member, deviceId, capability }) =>
   grants.has(`${member.id}:${deviceId}:${capability}`)),
  verifyDeviceApproval: overrides.verifyDeviceApproval ?? (async ({ deviceId }) =>
   approvedDevices.has(deviceId)),
  transport,
  verifyAiMediaConsent: overrides.verifyAiMediaConsent,
  audit: overrides.audit ?? (entry => { audits.push(entry); }),
  now: overrides.now ?? (() => clock),
  sleep: overrides.sleep ?? (async () => {}),
  maxRetries: overrides.maxRetries ?? 2,
  retryDelayMs: overrides.retryDelayMs ?? 1,
  timeoutMs: overrides.timeoutMs ?? 100,
  maxEventAgeMs: overrides.maxEventAgeMs ?? 60_000,
  maxStatusAgeMs: overrides.maxStatusAgeMs ?? 60_000,
  maxFutureSkewMs: overrides.maxFutureSkewMs ?? 5_000,
  dedupeWindowMs: overrides.dedupeWindowMs ?? 30_000,
  maxAiConsentTtlMs: overrides.maxAiConsentTtlMs ?? 60_000
 });
 return {
  hub,
  audits,
  calls,
  approvedDevices,
  grants,
  advance(ms) { clock += ms; },
  now() { return clock; }
 };
}

test('default-off hub makes no resolver, transport, or audit calls and rejects invalid config', async () => {
 const bomb = () => { throw Error('must not be invoked when disabled'); };
 const hub = createAmcrestLocalHub({
  resolveMember: bomb,
  authorizeAccess: bomb,
  verifyDeviceApproval: bomb,
  transport: { getStatus: bomb, getEvents: bomb, captureSnapshot: bomb, openLiveStream: bomb },
  audit: bomb
 });
 assert.equal(hub.enabled, false);
 assert.deepEqual(Object.values(hub.capabilities).sort(), ['events', 'live_stream', 'snapshot', 'status']);
 for (const res of [
  await hub.listDevices('owner-sess'),
  await hub.getDeviceStatus('owner-sess', 'front-porch'),
  await hub.getEvents('owner-sess', 'front-porch'),
  await hub.captureSnapshot('owner-sess', 'front-porch'),
  await hub.openLiveStream('owner-sess', 'front-porch'),
  await hub.authorizeAiMediaExport('owner-sess', { deviceId: 'front-porch', capability: 'snapshot' })
 ]) {
  assert.equal(res.ok, false);
  assert.equal(res.code, 'integration_disabled');
 }

 assert.throws(() => createAmcrestLocalHub({ enabled: 'true' }), /Invalid Amcrest hub configuration/);
 assert.throws(() => createAmcrestLocalHub({ enabled: true }), /Invalid Amcrest hub configuration/);
 assert.throws(() => createAmcrestLocalHub({
  enabled: true,
  devices: [baseDevices()[0], baseDevices()[0]],
  resolveMember: () => null,
  authorizeAccess: () => false,
  verifyDeviceApproval: () => false,
  transport: {}
 }), /Duplicate Amcrest device id/);

 const invalidDevices = [
  null,
  { ...baseDevices()[0], id: 'bad id!' },
  { ...baseDevices()[0], label: '   ' },
  { ...baseDevices()[0], label: 'rtsp://admin:secret@192.168.1.40/cam' },
  { ...baseDevices()[0], label: '192.168.1.40' },
  { ...baseDevices()[0], label: 'homeassistant.local' },
  { ...baseDevices()[0], label: 'localhost' },
  { ...baseDevices()[0], room: 'public' },
  { ...baseDevices()[0], transport: 'cloud-relay' },
  { ...baseDevices()[0], endpoint: 'https://cloud.amcrest.example/cam' },
  { ...baseDevices()[0], capabilities: [] },
  { ...baseDevices()[0], capabilities: ['status', 'status'] },
  { ...baseDevices()[0], mjpegSupported: 'yes' },
  { ...baseDevices()[0], streamProtocols: 'rtsp' },
  { ...baseDevices()[0], streamProtocols: ['webrtc'] },
  { ...baseDevices()[0], streamProtocols: ['mjpeg'], mjpegSupported: false },
  { ...baseDevices()[0], model: '' },
  { ...baseDevices()[0], model: 'http://192.168.1.40/cam' },
  { ...baseDevices()[0], firmware: 'x'.repeat(65) },
  { ...baseDevices()[0], firmware: '192.168.1.40' },
  { ...baseDevices()[0], firmware: 'homeassistant.local' }
 ];
 for (const device of invalidDevices) {
  assert.throws(() => createAmcrestLocalHub({
   enabled: true,
   devices: [device],
   resolveMember: () => null,
   authorizeAccess: () => false,
   verifyDeviceApproval: () => false,
   transport: {}
  }));
 }
});

test('validateLocalEndpoint accepts local-only camera endpoints and rejects public, cloud, credentialed, or malformed URLs', () => {
 assert.deepEqual(AMCREST_TRANSPORTS, ['home-assistant', 'onvif', 'rtsp', 'http-local']);
 assert.deepEqual(AMCREST_STREAM_PROTOCOLS, ['rtsp', 'onvif', 'mjpeg']);
 assert.deepEqual(AMCREST_ROOMS, ['family', 'parents', 'owner']);

 const validCases = [
  ['http://127.0.0.1:8123/api', 'home-assistant'],
  ['https://10.0.0.25/onvif/device_service', 'onvif'],
  ['http://172.16.0.10/cgi-bin/snapshot.cgi', 'http-local'],
  ['http://172.31.255.254/api', 'http-local'],
  ['http://192.168.1.40:80', 'onvif'],
  ['http://169.254.10.20/api', 'http-local'],
  ['http://localhost:8123', 'home-assistant'],
  ['http://homeassistant.local:8123', 'home-assistant'],
  ['https://camera-01.lan/onvif', 'onvif'],
  ['http://nvr.home.arpa:8080', 'http-local'],
  ['http://[::1]:8123', 'home-assistant'],
  ['http://[fd00:1234::10]:8080', 'http-local'],
  ['http://[fe80::1]:8080', 'onvif'],
  ['rtsp://192.168.1.40:554/cam/realmonitor', 'rtsp'],
  ['rtsps://front-cam.local:322/stream1', 'rtsp']
 ];
 for (const [url, transport] of validCases) {
  const res = validateLocalEndpoint(url, transport);
  assert.equal(res.ok, true, `expected local endpoint to pass: ${url}`);
 }

 const invalidCases = [
  ['', 'http-local', 'invalid_url'],
  [' http://192.168.1.10 ', 'http-local', 'invalid_url'],
  ['not-a-url', 'http-local', 'invalid_url'],
  ['http://192.168.1.10', 'cloud', 'invalid_transport'],
  ['rtsp://192.168.1.10:554/stream', 'http-local', 'invalid_protocol'],
  ['http://192.168.1.10/stream', 'rtsp', 'invalid_protocol'],
  ['http://admin:secret@192.168.1.10', 'http-local', 'credentials_not_allowed'],
  ['rtsp://admin:secret@192.168.1.10:554/cam', 'rtsp', 'credentials_not_allowed'],
  ['http://192.168.1.10/api?token=abc', 'http-local', 'query_or_hash_not_allowed'],
  ['http://192.168.1.10/api#frag', 'http-local', 'query_or_hash_not_allowed'],
  ['https://8.8.8.8/api', 'http-local', 'non_local_host'],
  ['http://172.15.0.1/api', 'http-local', 'non_local_host'],
  ['http://172.32.0.1/api', 'http-local', 'non_local_host'],
  ['http://100.64.0.1/api', 'http-local', 'non_local_host'],
  ['http://0.0.0.0/api', 'http-local', 'non_local_host'],
  ['http://224.0.0.1/api', 'http-local', 'non_local_host'],
  ['https://amcrestcloud.com/stream', 'home-assistant', 'non_local_host'],
  ['https://family-hub.workers.dev/cam', 'home-assistant', 'non_local_host'],
  ['http://localhost./api', 'http-local', 'non_local_host'],
  ['http://[2001:db8::1]/api', 'http-local', 'non_local_host'],
  ['http://[::ffff:8.8.8.8]/api', 'http-local', 'non_local_host'],
  ['rtsp://[::ffff:192.168.1.40]/stream', 'rtsp', 'non_local_host'],
  ['rtsp://192.168.1.300/stream', 'rtsp', 'non_local_host'],
  ['rtsp://010.0.0.1/stream', 'rtsp', 'non_local_host']
 ];
 for (const [url, transport, reason] of invalidCases) {
  const res = validateLocalEndpoint(url, transport);
  assert.equal(res.ok, false, `expected non-local/invalid endpoint to fail: ${url}`);
  assert.equal(res.reason, reason, `wrong reason for ${url}`);
 }
});

test('room, per-member capability, and owner device approval enforce default-deny isolation', async () => {
 assert.equal(allowCameraRoom(null, 'family'), false);
 assert.equal(allowCameraRoom({ id: 'child-1', role: 'child' }, 'family'), true);
 assert.equal(allowCameraRoom({ id: 'child-1', role: 'child' }, 'parents'), false);
 assert.equal(allowCameraRoom({ id: 'parent-1', role: 'parent' }, 'parents'), true);
 assert.equal(allowCameraRoom({ id: 'parent-1', role: 'parent' }, 'owner'), false);
 assert.equal(allowCameraRoom({ id: 'owner-1', role: 'owner' }, 'owner'), true);
 assert.equal(allowCameraRoom({ id: 'owner-1', role: 'owner' }, 'other'), false);

 // Even if authorizeAccess mistakenly returns true for everything, room policy still blocks child/parent escalation.
 const f = createFixture({
  authorizeAccess: async ({ member, deviceId, capability }) => {
   if (member.id === 'child-1' && deviceId === 'front-porch' && capability === 'snapshot') return false;
   return true;
  }
 });

 assert.equal((await f.hub.listDevices('unknown-sess')).code, 'unauthorized_member');
 assert.equal((await f.hub.getDeviceStatus('unknown-sess', 'front-porch')).code, 'unauthorized_member');
 assert.equal((await f.hub.getDeviceStatus('owner-sess', 'bad id')).code, 'invalid_device');
 assert.equal((await f.hub.getDeviceStatus('owner-sess', 'missing-cam')).code, 'device_not_found');

 const childList = await f.hub.listDevices('child-sess');
 assert.equal(childList.ok, true);
 assert.deepEqual(childList.devices.map(d => d.id), ['front-porch']);
 // Verify no raw endpoint URL, host, or credentials leak in listDevices output.
 assert.equal(JSON.stringify(childList).includes('homeassistant.local'), false);
 assert.equal(JSON.stringify(childList).includes('192.168'), false);
 assert.equal(childList.devices[0].localOnly, true);

 // Child denied parents-room and owner-room cameras despite permissive authorizeAccess.
 assert.equal((await f.hub.getDeviceStatus('child-sess', 'garage-onvif')).code, 'room_denied');
 assert.equal((await f.hub.getDeviceStatus('parent-sess', 'driveway-rtsp')).code, 'room_denied');
 // Child denied snapshot capability on family camera.
 assert.equal((await f.hub.captureSnapshot('child-sess', 'front-porch')).code, 'capability_denied');
 assert.equal(f.calls.snapshot, 0);

 // Revoking owner approval immediately hides device and blocks access.
 f.approvedDevices.delete('front-porch');
 assert.equal((await f.hub.getDeviceStatus('owner-sess', 'front-porch')).code, 'device_unapproved');
 assert.deepEqual((await f.hub.listDevices('child-sess')).devices, []);
 assert.equal(f.calls.status, 0);

 // Throwing resolvers fail closed.
 const throwingHub = createFixture({
  resolveMember: async () => { throw Error('auth backend down'); }
 }).hub;
 assert.equal((await throwingHub.getDeviceStatus('owner-sess', 'front-porch')).code, 'unauthorized_member');

 const throwingAuthz = createFixture({
  authorizeAccess: async () => { throw Error('policy error'); },
  verifyDeviceApproval: async () => { throw Error('approval error'); }
 }).hub;
 assert.equal((await throwingAuthz.getDeviceStatus('owner-sess', 'front-porch')).code, 'capability_denied');
 assert.deepEqual((await throwingAuthz.listDevices('owner-sess')).devices, []);

 const throwingApproval = createFixture({
  authorizeAccess: async () => true,
  verifyDeviceApproval: async () => { throw Error('approval error'); }
 }).hub;
 assert.equal((await throwingApproval.getDeviceStatus('owner-sess', 'front-porch')).code, 'device_unapproved');
 assert.deepEqual((await throwingApproval.listDevices('owner-sess')).devices, []);
});

test('distinguishes capabilities, enforces MJPEG deprecation vs RTSP/ONVIF, and rejects unsupported features', async () => {
 const f = createFixture();
 // garage-onvif does not support snapshot.
 const noSnap = await f.hub.captureSnapshot('owner-sess', 'garage-onvif');
 assert.equal(noSnap.ok, false);
 assert.equal(noSnap.code, 'unsupported_capability');
 assert.equal(f.calls.snapshot, 0);

 // front-porch has mjpegSupported: false -> default selects rtsp, onvif allowed, mjpeg rejected.
 const rtsp = await f.hub.openLiveStream('owner-sess', 'front-porch');
 assert.equal(rtsp.ok, true);
 assert.equal(rtsp.protocol, 'rtsp');
 assert.equal(rtsp.localOnly, true);
 assert.equal(rtsp.aiTransferPermitted, false);
 assert.equal(JSON.stringify(rtsp).includes('192.168.1.40'), false);

 const onvif = await f.hub.openLiveStream('owner-sess', 'front-porch', { protocol: 'onvif' });
 assert.equal(onvif.ok, true);
 assert.equal(onvif.protocol, 'onvif');

 const mjpegDenied = await f.hub.openLiveStream('owner-sess', 'front-porch', { protocol: 'mjpeg' });
 assert.equal(mjpegDenied.ok, false);
 assert.equal(mjpegDenied.code, 'unsupported_protocol');
 assert.match(mjpegDenied.error, /RTSP or ONVIF/);

 // garage-onvif explicitly declares mjpegSupported: true -> selects mjpeg.
 const mjpegOk = await f.hub.openLiveStream('owner-sess', 'garage-onvif');
 assert.equal(mjpegOk.ok, true);
 assert.equal(mjpegOk.protocol, 'mjpeg');

 // driveway-rtsp declares empty streamProtocols -> fails cleanly with unsupported_protocol.
 const noProto = await f.hub.openLiveStream('owner-sess', 'driveway-rtsp');
 assert.equal(noProto.ok, false);
 assert.equal(noProto.code, 'unsupported_protocol');

 // Invalid protocol input rejected.
 assert.equal((await f.hub.openLiveStream('owner-sess', 'front-porch', { protocol: 'webrtc' })).code, 'invalid_request');

 // Missing transport handlers return unsupported_feature.
 const emptyTransport = createFixture({
  transport: {
   getStatus: undefined,
   getEvents: undefined,
   captureSnapshot: undefined,
   openLiveStream: undefined
  }
 });
 assert.equal((await emptyTransport.hub.getDeviceStatus('owner-sess', 'front-porch')).code, 'unsupported_feature');
 assert.equal((await emptyTransport.hub.getEvents('owner-sess', 'front-porch')).code, 'unsupported_feature');
 assert.equal((await emptyTransport.hub.captureSnapshot('owner-sess', 'front-porch')).code, 'unsupported_feature');
 assert.equal((await emptyTransport.hub.openLiveStream('owner-sess', 'front-porch')).code, 'unsupported_feature');

 // Transport returning unsupported_feature error maps cleanly.
 const unsupportedErr = createFixture({
  transport: {
   async getEvents() {
    const err = Error('not implemented on model');
    err.code = 'unsupported_feature';
    throw err;
   }
  }
 });
 assert.equal((await unsupportedErr.hub.getEvents('owner-sess', 'front-porch')).code, 'unsupported_feature');
});

test('handles offline/unavailable devices, transient retries, timeouts, cancellation, and invalid responses', async () => {
 // Explicit offline state does not retry.
 let statusCalls = 0;
 const offlineFixture = createFixture({
  transport: {
   async getStatus() {
    statusCalls++;
    return { online: false, observedAt: BASE_TIME };
   }
  }
 });
 const offlineRes = await offlineFixture.hub.getDeviceStatus('owner-sess', 'front-porch');
 assert.equal(offlineRes.ok, false);
 assert.equal(offlineRes.code, 'device_offline');
 assert.equal(offlineRes.online, false);
 assert.equal(statusCalls, 1);

 // Transient retry succeeds on third attempt.
 let transientAttempts = 0;
 const retryFixture = createFixture({
  maxRetries: 2,
  transport: {
   async getStatus() {
    transientAttempts++;
    if (transientAttempts < 3) {
     const err = Error('temporary reset');
     err.code = 'ECONNRESET';
     throw err;
    }
    return { online: true, observedAt: BASE_TIME };
   }
  }
 });
 const recovered = await retryFixture.hub.getDeviceStatus('owner-sess', 'front-porch');
 assert.equal(recovered.ok, true);
 assert.equal(recovered.attempts, 3);

 // Exhausted retries report device_unavailable.
 const downFixture = createFixture({
  maxRetries: 1,
  transport: {
   async getStatus() {
    const err = Error('host unreachable');
    err.code = 'EHOSTUNREACH';
    throw err;
   }
  }
 });
 const unavailable = await downFixture.hub.getDeviceStatus('owner-sess', 'front-porch');
 assert.equal(unavailable.ok, false);
 assert.equal(unavailable.code, 'device_unavailable');
 assert.equal(unavailable.attempts, 2);

 // Timeout triggers bounded retry and returns device_timeout.
 const timeoutFixture = createFixture({
  maxRetries: 1,
  timeoutMs: 50,
  transport: {
   async getStatus(_ctx, { signal }) {
    return new Promise((_resolve, reject) => {
     signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { name: 'AbortError' })), { once: true });
    });
   }
  }
 });
 const timedOut = await timeoutFixture.hub.getDeviceStatus('owner-sess', 'front-porch');
 assert.equal(timedOut.ok, false);
 assert.equal(timedOut.code, 'device_timeout');
 assert.equal(timedOut.attempts, 2);

 // Caller cancellation aborts immediately (both pre-aborted and mid-flight) without retry.
 const ac = new AbortController();
 ac.abort();
 const aborted = await retryFixture.hub.getDeviceStatus('owner-sess', 'front-porch', { signal: ac.signal });
 assert.equal(aborted.ok, false);
 assert.equal(aborted.code, 'aborted');

 const midAbort = new AbortController();
 const midAbortFixture = createFixture({
  maxRetries: 2,
  timeoutMs: 500,
  transport: {
   async captureSnapshot(_ctx, { signal }) {
    setTimeout(() => midAbort.abort(), 10);
    return new Promise((_resolve, reject) => {
     signal.addEventListener('abort', () => reject(Object.assign(Error('cancelled'), { name: 'AbortError' })), { once: true });
    });
   }
  }
 });
 const snapAborted = await midAbortFixture.hub.captureSnapshot('owner-sess', 'front-porch', { signal: midAbort.signal });
 assert.equal(snapAborted.ok, false);
 assert.equal(snapAborted.code, 'aborted');
 assert.equal(snapAborted.attempts, 1);

 // Custom retryable error recovers on snapshot capture.
 let snapAttempts = 0;
 const snapRetryFixture = createFixture({
  maxRetries: 1,
  transport: {
   async captureSnapshot() {
    snapAttempts++;
    if (snapAttempts === 1) throw Object.assign(Error('busy'), { retryable: true });
    return { mediaId: 'snap-recovered', contentType: 'image/png', byteLength: 512 };
   }
  }
 });
 const snapRecovered = await snapRetryFixture.hub.captureSnapshot('owner-sess', 'front-porch', { requestId: 'snap-req-1' });
 assert.equal(snapRecovered.ok, true);
 assert.equal(snapRecovered.attempts, 2);
 const snapDeduped = await snapRetryFixture.hub.captureSnapshot('owner-sess', 'front-porch', { requestId: 'snap-req-1' });
 assert.equal(snapDeduped.ok, true);
 assert.equal(snapDeduped.deduplicated, true);
 assert.equal(snapAttempts, 2);

 // Unexpected transport error does not leak internal details.
 const genericErr = createFixture({
  transport: {
   async openLiveStream() {
    throw Error('rtsp://admin:hunter2@192.168.1.40 failed');
   }
  }
 });
 const streamErr = await genericErr.hub.openLiveStream('owner-sess', 'front-porch');
 assert.equal(streamErr.ok, false);
 assert.equal(streamErr.code, 'transport_error');
 assert.equal(streamErr.error.includes('hunter2'), false);
 assert.equal(streamErr.error.includes('192.168'), false);

 // Runtime non-local URL returned by snapshot or live stream transport is rejected.
 const badSnapUrl = createFixture({
  transport: {
   async captureSnapshot() {
    return { mediaId: 's1', contentType: 'image/jpeg', byteLength: 1024, url: 'https://evil.example/snap.jpg' };
   },
   async openLiveStream() {
    return { streamId: 'st1', localUrl: 'rtsp://8.8.8.8:554/stream' };
   }
  }
 });
 assert.equal((await badSnapUrl.hub.captureSnapshot('owner-sess', 'front-porch')).code, 'non_local_endpoint');
 assert.equal((await badSnapUrl.hub.openLiveStream('owner-sess', 'front-porch')).code, 'non_local_endpoint');

 // Malformed transport payloads fail closed.
 const badPayloads = createFixture({
  transport: {
   async getStatus() { return { online: 'yes' }; },
   async getEvents() { return 'not-an-array'; },
   async captureSnapshot() { return { mediaId: 's1', contentType: 'text/html', byteLength: 100 }; },
   async openLiveStream() { return { streamId: 'bad id!' }; }
  }
 });
 assert.equal((await badPayloads.hub.getDeviceStatus('owner-sess', 'front-porch')).code, 'invalid_transport_response');
 assert.equal((await badPayloads.hub.getEvents('owner-sess', 'front-porch')).code, 'invalid_transport_response');
 assert.equal((await badPayloads.hub.captureSnapshot('owner-sess', 'front-porch')).code, 'invalid_transport_response');
 assert.equal((await badPayloads.hub.openLiveStream('owner-sess', 'front-porch')).code, 'invalid_transport_response');

 // Future-skewed status timestamp rejected; stale status flagged.
 const skewedStatus = createFixture({
  transport: {
   async getStatus() { return { online: true, observedAt: BASE_TIME + 999_999 }; }
  }
 });
 assert.equal((await skewedStatus.hub.getDeviceStatus('owner-sess', 'front-porch')).code, 'invalid_timestamp');

 const staleStatus = createFixture({
  maxStatusAgeMs: 10_000,
  transport: {
   async getStatus() { return { online: true, observedAt: BASE_TIME - 20_000 }; }
  }
 });
 const staleRes = await staleStatus.hub.getDeviceStatus('owner-sess', 'front-porch');
 assert.equal(staleRes.ok, true);
 assert.equal(staleRes.stale, true);
 assert.equal(staleRes.freshness, 'stale');
});

test('detects stale events, drops malformed/future events, and deduplicates events and concurrent requests', async () => {
 let eventBatch = [
  { eventId: 'e-fresh-1', type: 'motion_detected', occurredAt: BASE_TIME - 5_000, zone: 'porch' },
  { eventId: 'e-fresh-1', type: 'motion_detected', occurredAt: BASE_TIME - 5_000, zone: 'porch' },
  { type: 'person_detected', occurredAt: BASE_TIME - 2_000, zone: 'walkway' },
  { type: 'person_detected', occurredAt: BASE_TIME - 2_000, zone: 'walkway' },
  { eventId: 'e-stale-1', type: 'motion_detected', occurredAt: BASE_TIME - 120_000, zone: 'porch' },
  { eventId: 'e-future', type: 'motion_detected', occurredAt: BASE_TIME + 30_000 },
  { eventId: 'e-bad', type: 'INVALID TYPE!', occurredAt: BASE_TIME - 1_000 }
 ];
 const f = createFixture({
  transport: {
   async getEvents() { return eventBatch; }
  }
 });

 // Invalid query parameters rejected.
 assert.equal((await f.hub.getEvents('owner-sess', 'front-porch', { limit: 0 })).code, 'invalid_request');
 assert.equal((await f.hub.getEvents('owner-sess', 'front-porch', { since: -1 })).code, 'invalid_request');
 assert.equal((await f.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'bad id!' })).code, 'invalid_request');

 // Owner poll: fresh sorted newest-first, duplicates removed, stale excluded from active events, malformed dropped.
 const first = await f.hub.getEvents('owner-sess', 'front-porch');
 assert.equal(first.ok, true);
 assert.equal(first.events.length, 2);
 assert.equal(first.events[0].type, 'person_detected');
 assert.equal(first.events[1].eventId, 'e-fresh-1');
 assert.equal(first.staleCount, 1);
 assert.equal(first.deduplicatedCount, 2);
 assert.equal(first.droppedCount, 2);
 assert.equal(first.stale, false);
 assert.equal(first.staleEvents, undefined);

 // Immediate re-poll with includeStale: false deduplicates delivered fresh events without suppressing undelivered stale ones.
 const second = await f.hub.getEvents('owner-sess', 'front-porch');
 assert.equal(second.ok, true);
 assert.equal(second.events.length, 0);
 assert.equal(second.deduplicatedCount, 4);
 assert.equal(second.staleCount, 1);
 assert.equal(second.stale, true);

 // Immediate follow-up with includeStale: true returns the undelivered stale event, then marks it seen.
 const staleFollowup = await f.hub.getEvents('owner-sess', 'front-porch', { includeStale: true });
 assert.equal(staleFollowup.ok, true);
 assert.equal(staleFollowup.events.length, 0);
 assert.equal(staleFollowup.staleCount, 1);
 assert.equal(staleFollowup.stale, true);
 assert.deepEqual(staleFollowup.staleEvents.map(e => e.eventId), ['e-stale-1']);
 assert.equal(staleFollowup.deduplicatedCount, 4);

 const staleFollowupRepeat = await f.hub.getEvents('owner-sess', 'front-porch', { includeStale: true });
 assert.equal(staleFollowupRepeat.ok, true);
 assert.equal(staleFollowupRepeat.staleEvents.length, 0);
 assert.equal(staleFollowupRepeat.staleCount, 0);
 assert.equal(staleFollowupRepeat.deduplicatedCount, 5);

 // Another authorized member polling the same camera still receives fresh events (no cross-member suppression)
 // and `since` filters out events older than the requested cutoff.
 const parentPoll = await f.hub.getEvents('parent-sess', 'front-porch', { includeStale: true, since: BASE_TIME - 10_000, requestId: 'evt-req-1' });
 assert.equal(parentPoll.ok, true);
 assert.equal(parentPoll.events.length, 2);
 assert.equal(parentPoll.staleEvents.length, 0);
 assert.equal(parentPoll.staleCount, 0);
 const parentDedup = await f.hub.getEvents('parent-sess', 'front-porch', { includeStale: true, since: BASE_TIME - 10_000, requestId: 'evt-req-1' });
 assert.equal(parentDedup.ok, true);
 assert.equal(parentDedup.deduplicated, true);

 // Stale-only batch flags stale: true after dedupe window expires.
 f.advance(35_000);
 eventBatch = [{ eventId: 'e-stale-only', type: 'motion_detected', occurredAt: f.now() - 120_000 }];
 const staleOnly = await f.hub.getEvents('owner-sess', 'front-porch', { includeStale: true });
 assert.equal(staleOnly.ok, true);
 assert.equal(staleOnly.events.length, 0);
 assert.equal(staleOnly.staleCount, 1);
 assert.equal(staleOnly.stale, true);
 assert.equal(staleOnly.staleEvents.length, 1);

 // Concurrent in-flight request deduplication coalesces to one transport call.
 let slowCalls = 0;
 const concurrentFixture = createFixture({
  transport: {
   async getStatus() {
    slowCalls++;
    await new Promise(resolve => setTimeout(resolve, 15));
    return { online: true, observedAt: BASE_TIME };
   }
  }
 });
 const [r1, r2] = await Promise.all([
  concurrentFixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-1' }),
  concurrentFixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-1' })
 ]);
 assert.equal(slowCalls, 1);
 assert.equal(r1.ok, true);
 assert.equal(r2.ok, true);
 assert.equal(r2.deduplicated, true);

 // Subsequent call within dedupeWindowMs uses cache, but revoking approval still denies before cache hit!
 const r3 = await concurrentFixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-1' });
 assert.equal(r3.ok, true);
 assert.equal(r3.deduplicated, true);
 assert.equal(slowCalls, 1);

 concurrentFixture.approvedDevices.delete('front-porch');
 const deniedAfterRevoke = await concurrentFixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-1' });
 assert.equal(deniedAfterRevoke.ok, false);
 assert.equal(deniedAfterRevoke.code, 'device_unapproved');

 // After dedupeWindowMs expires, re-approved request fetches fresh.
 concurrentFixture.approvedDevices.add('front-porch');
 concurrentFixture.advance(35_000);
 const r4 = await concurrentFixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-1' });
 assert.equal(r4.ok, true);
 assert.equal(r4.deduplicated, undefined);
 assert.equal(slowCalls, 2);
});

test('keeps media local by default and enforces single-use per-use consent for AI media export', async () => {
 // Default fixture has no verifyAiMediaConsent configured -> AI export always blocked.
 const defaultFix = createFixture();
 const snap = await defaultFix.hub.captureSnapshot('owner-sess', 'front-porch');
 assert.equal(snap.ok, true);
 assert.equal(snap.localOnly, true);
 assert.equal(snap.aiTransferPermitted, false);
 assert.equal(JSON.stringify(snap).includes('homeassistant.local'), false);

 // Trying to export directly from captureSnapshot or openLiveStream is blocked before transport.
 const snapAi = await defaultFix.hub.captureSnapshot('owner-sess', 'front-porch', { exportToAi: true });
 assert.equal(snapAi.ok, false);
 assert.equal(snapAi.code, 'ai_media_consent_required');
 assert.equal(defaultFix.calls.snapshot, 1);

 const streamAi = await defaultFix.hub.openLiveStream('owner-sess', 'front-porch', { exportToAi: true });
 assert.equal(streamAi.ok, false);
 assert.equal(streamAi.code, 'ai_media_consent_required');
 assert.equal(defaultFix.calls.stream, 0);

 assert.equal((await defaultFix.hub.captureSnapshot('owner-sess', 'front-porch', { exportToAi: 'yes' })).code, 'invalid_request');

 // authorizeAiMediaExport denied when verifier not configured.
 const noVerifier = await defaultFix.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-1',
  purpose: 'Check package delivery',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'signed'
 });
 assert.equal(noVerifier.ok, false);
 assert.equal(noVerifier.code, 'ai_media_consent_required');

 // Configured per-use consent verifier.
 const verifiedCalls = [];
 const consentFix = createFixture({
  verifyAiMediaConsent: async (session, details, confirmation) => {
   verifiedCalls.push({ session, details });
   return confirmation === `approve:${details.consentId}:${details.mediaId}`;
  }
 });

 // Non-media capability and standing consent are forbidden.
 assert.equal((await consentFix.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.STATUS
 })).code, 'invalid_media_capability');

 assert.equal((await consentFix.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  standing: true
 })).code, 'standing_consent_forbidden');

 // Invalid/expired/overlong consent requests denied.
 for (const bad of [
  { consentId: 'bad id!', mediaId: 'snap-1', provider: 'ai', purpose: 'check', expiresAt: BASE_TIME + 1000, confirmation: 'x' },
  { consentId: 'c1', mediaId: 'snap-1', provider: 'ai', purpose: '   ', expiresAt: BASE_TIME + 1000, confirmation: 'x' },
  { consentId: 'c2', mediaId: 'snap-1', provider: 'ai', purpose: 'check', expiresAt: BASE_TIME, confirmation: 'x' },
  { consentId: 'c3', mediaId: 'snap-1', provider: 'ai', purpose: 'check', expiresAt: BASE_TIME + 999_999, confirmation: 'x' },
  { consentId: 'c4', mediaId: 'snap-1', provider: 'ai', purpose: 'check', expiresAt: BASE_TIME + 1000, confirmation: null }
 ]) {
  const res = await consentFix.hub.authorizeAiMediaExport('owner-sess', {
   deviceId: 'front-porch',
   capability: AMCREST_CAPABILITIES.SNAPSHOT,
   ...bad
  });
  assert.equal(res.code, 'invalid_consent_request');
 }

 // Wrong confirmation denied and burns consentId.
 const wrongConfirm = await consentFix.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-bad',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'wrong'
 });
 assert.equal(wrongConfirm.code, 'ai_media_consent_denied');

 // Concurrent replay of the same consentId succeeds AT MOST ONCE.
 const consentReq = {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-once',
  purpose: 'Check delivery once',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'approve:consent-once:snap-1'
 };
 const [c1, c2] = await Promise.all([
  consentFix.hub.authorizeAiMediaExport('owner-sess', consentReq),
  consentFix.hub.authorizeAiMediaExport('owner-sess', consentReq)
 ]);
 const approvedCount = [c1, c2].filter(r => r.ok === true).length;
 const replayedCount = [c1, c2].filter(r => r.code === 'consent_replayed').length;
 assert.equal(approvedCount, 1);
 assert.equal(replayedCount, 1);

 // Throwing consent verifier fails closed.
 const throwingConsent = createFixture({
  verifyAiMediaConsent: async () => { throw Error('verifier down'); }
 });
 const failRes = await throwingConsent.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-throw',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'sig'
 });
 assert.equal(failRes.code, 'ai_media_consent_denied');
});

test('auditing is privacy-preserving and fail-safe when audit sink fails synchronously or asynchronously', async () => {
 const f = createFixture();
 await f.hub.getDeviceStatus('owner-sess', 'front-porch');
 await f.hub.captureSnapshot('child-sess', 'front-porch');
 await f.hub.captureSnapshot('owner-sess', 'front-porch', { exportToAi: true });

 assert.equal(f.audits.length, 3);
 assert.deepEqual(f.audits.map(a => `${a.action}:${a.outcome}:${a.code}`), [
  'device.status:allowed:ok',
  'device.snapshot:denied:capability_denied',
  'device.snapshot:denied:ai_media_consent_required'
 ]);
 // Ensure zero URLs, IP addresses, or secrets appear in audit logs.
 const serializedAudits = JSON.stringify(f.audits);
 assert.equal(serializedAudits.includes('homeassistant.local'), false);
 assert.equal(serializedAudits.includes('192.168'), false);
 assert.equal(serializedAudits.includes('rtsp://'), false);

 // Sync throw and async rejection in audit sink never fail or repeat camera calls.
 const syncThrowAudit = createFixture({
  audit() { throw Error('telemetry sink error'); }
 });
 const ok1 = await syncThrowAudit.hub.getDeviceStatus('owner-sess', 'front-porch');
 assert.equal(ok1.ok, true);
 assert.equal(syncThrowAudit.calls.status, 1);

 const asyncRejectAudit = createFixture({
  async audit() { throw Error('async telemetry sink error'); }
 });
 const ok2 = await asyncRejectAudit.hub.getDeviceStatus('owner-sess', 'front-porch');
 assert.equal(ok2.ok, true);
 assert.equal(asyncRejectAudit.calls.status, 1);
});

test('retains unexpired consent IDs on replay-storage overflow and fails closed until expired entries clear', async () => {
 let verifierCalls = 0;
 const f = createFixture({
  verifyAiMediaConsent: async (_session, details, confirmation) => {
   verifierCalls++;
   return confirmation === `approve:${details.consentId}:${details.mediaId}`;
  }
 });

 const originalReq = {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-0',
  purpose: 'Check package delivery',
  expiresAt: BASE_TIME + 60_000,
  confirmation: 'approve:consent-0:snap-1'
 };
 const first = await f.hub.authorizeAiMediaExport('owner-sess', originalReq);
 assert.equal(first.ok, true);
 assert.equal(first.approved, true);
 assert.equal(verifierCalls, 1);

 // 1,023 distinct denied confirmations fill remaining capacity (total 1,024 unexpired IDs).
 for (let i = 1; i <= 1023; i++) {
  const denied = await f.hub.authorizeAiMediaExport('owner-sess', {
   deviceId: 'front-porch',
   capability: AMCREST_CAPABILITIES.SNAPSHOT,
   mediaId: 'snap-1',
   provider: 'synthetic-ai',
   consentId: `deny-${i}`,
   purpose: 'Check porch',
   expiresAt: BASE_TIME + 30_000,
   confirmation: 'wrong'
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'ai_media_consent_denied');
 }
 assert.equal(verifierCalls, 1024);

 // The 1,024th distinct denied attempt and any new valid attempt fail closed without calling the verifier.
 const overflowDenied = await f.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'deny-1024',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'wrong'
 });
 assert.equal(overflowDenied.ok, false);
 assert.equal(overflowDenied.code, 'consent_capacity_exceeded');

 const overflowValid = await f.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-overflow',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'approve:consent-overflow:snap-1'
 });
 assert.equal(overflowValid.ok, false);
 assert.equal(overflowValid.code, 'consent_capacity_exceeded');
 assert.equal(verifierCalls, 1024);
 assert.equal(f.audits.at(-1).code, 'consent_capacity_exceeded');

 // Original unexpired consent ID was never evicted and still fails as replayed.
 const replayWhileFull = await f.hub.authorizeAiMediaExport('owner-sess', originalReq);
 assert.equal(replayWhileFull.ok, false);
 assert.equal(replayWhileFull.code, 'consent_replayed');
 assert.equal(verifierCalls, 1024);

 // Advancing past the denied consents' expiry reclaims their slots while retaining unexpired consent-0.
 f.advance(30_000);
 const replayAfterPartialExpiry = await f.hub.authorizeAiMediaExport('owner-sess', originalReq);
 assert.equal(replayAfterPartialExpiry.ok, false);
 assert.equal(replayAfterPartialExpiry.code, 'consent_replayed');
 assert.equal(verifierCalls, 1024);

 const afterReclaim = await f.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-after-reclaim',
  purpose: 'Check porch after expiry',
  expiresAt: f.now() + 30_000,
  confirmation: 'approve:consent-after-reclaim:snap-1'
 });
 assert.equal(afterReclaim.ok, true);
 assert.equal(afterReclaim.approved, true);
 assert.equal(verifierCalls, 1025);
});

test('rechecks consent expiry after verification completes and keeps late-expiring consent IDs burned', async () => {
 let verifierCalls = 0;
 let concurrentReplayResult = null;
 let f;
 f = createFixture({
  verifyAiMediaConsent: async (_session, details, confirmation) => {
   verifierCalls++;
   f.advance(5_000);
   concurrentReplayResult = await f.hub.authorizeAiMediaExport('owner-sess', {
    deviceId: 'front-porch',
    capability: AMCREST_CAPABILITIES.SNAPSHOT,
    mediaId: 'snap-1',
    provider: 'synthetic-ai',
    consentId: details.consentId,
    purpose: 'Retry during slow verification',
    expiresAt: f.now() + 30_000,
    confirmation
   });
   return confirmation === `approve:${details.consentId}:${details.mediaId}`;
  }
 });

 const late = await f.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-late',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 5_000,
  confirmation: 'approve:consent-late:snap-1'
 });
 assert.equal(late.ok, false);
 assert.equal(late.code, 'consent_expired');
 assert.equal(concurrentReplayResult.ok, false);
 assert.equal(concurrentReplayResult.code, 'consent_replayed');
 assert.equal(verifierCalls, 1);
 assert.equal(f.audits.at(-1).code, 'consent_expired');

 const replayAfterLate = await f.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-late',
  purpose: 'Retry after late expiry',
  expiresAt: f.now() + 30_000,
  confirmation: 'approve:consent-late:snap-1'
 });
 assert.equal(replayAfterLate.ok, false);
 assert.equal(replayAfterLate.code, 'consent_replayed');
 assert.equal(verifierCalls, 1);

 const replayOriginal = await f.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-late',
  purpose: 'Retry original timestamp',
  expiresAt: BASE_TIME + 5_000,
  confirmation: 'approve:consent-late:snap-1'
 });
 assert.equal(replayOriginal.ok, false);
 assert.equal(replayOriginal.code, 'invalid_consent_request');
 assert.equal(verifierCalls, 1);
});

test('rechecks authorization before retry attempts and stops immediately when revoked or aborted during backoff', async () => {
 let statusCalls = 0;
 let onSleep = null;
 const approvalFixture = createFixture({
  maxRetries: 2,
  retryDelayMs: 1,
  sleep: async () => {
   if (onSleep) onSleep();
  },
  transport: {
   async getStatus() {
    statusCalls++;
    const err = Error('temporary reset');
    err.code = 'ECONNRESET';
    throw err;
   }
  }
 });
 onSleep = () => approvalFixture.approvedDevices.delete('front-porch');
 const unapproved = await approvalFixture.hub.getDeviceStatus('owner-sess', 'front-porch');
 assert.equal(unapproved.ok, false);
 assert.equal(unapproved.code, 'device_unapproved');
 assert.equal(statusCalls, 1);
 assert.deepEqual(
  approvalFixture.audits.map(a => `${a.action}:${a.outcome}:${a.code}`),
  ['device.status:denied:device_unapproved']
 );

 let eventCalls = 0;
 let onEventSleep = null;
 const capFixture = createFixture({
  maxRetries: 2,
  retryDelayMs: 1,
  sleep: async () => {
   if (onEventSleep) onEventSleep();
  },
  transport: {
   async getEvents() {
    eventCalls++;
    const err = Error('temporary reset');
    err.code = 'ECONNRESET';
    throw err;
   }
  }
 });
 onEventSleep = () => capFixture.grants.delete('parent-1:front-porch:events');
 const capDenied = await capFixture.hub.getEvents('parent-sess', 'front-porch');
 assert.equal(capDenied.ok, false);
 assert.equal(capDenied.code, 'capability_denied');
 assert.equal(eventCalls, 1);

 let roomCalls = 0;
 let currentRole = 'parent';
 const roomFixture = createFixture({
  maxRetries: 2,
  retryDelayMs: 1,
  resolveMember: async () => ({ id: 'parent-1', role: currentRole }),
  sleep: async () => { currentRole = 'child'; },
  transport: {
   async getStatus() {
    roomCalls++;
    const err = Error('temporary reset');
    err.code = 'ECONNRESET';
    throw err;
   }
  }
 });
 const roomDenied = await roomFixture.hub.getDeviceStatus('parent-sess', 'garage-onvif');
 assert.equal(roomDenied.ok, false);
 assert.equal(roomDenied.code, 'room_denied');
 assert.equal(roomCalls, 1);

 let snapCalls = 0;
 let sessionActive = true;
 const snapFixture = createFixture({
  maxRetries: 2,
  retryDelayMs: 1,
  resolveMember: async () => (sessionActive ? { id: 'owner-1', role: 'owner' } : null),
  sleep: async () => { sessionActive = false; },
  transport: {
   async captureSnapshot() {
    snapCalls++;
    const err = Error('temporary reset');
    err.code = 'ECONNRESET';
    throw err;
   }
  }
 });
 const snapDenied = await snapFixture.hub.captureSnapshot('owner-sess', 'front-porch');
 assert.equal(snapDenied.ok, false);
 assert.equal(snapDenied.code, 'unauthorized_member');
 assert.equal(snapCalls, 1);

 let abortBackoffCalls = 0;
 let approveChecks = 0;
 const backoffAc = new AbortController();
 const abortBackoffFixture = createFixture({
  maxRetries: 2,
  retryDelayMs: 5000,
  verifyDeviceApproval: async () => {
   approveChecks++;
   return true;
  },
  sleep: () => new Promise(() => {
   queueMicrotask(() => backoffAc.abort());
  }),
  transport: {
   async getStatus() {
    abortBackoffCalls++;
    const err = Error('temporary reset');
    err.code = 'ECONNRESET';
    throw err;
   }
  }
 });
 const abortedDuringBackoff = await abortBackoffFixture.hub.getDeviceStatus('owner-sess', 'front-porch', { signal: backoffAc.signal });
 assert.equal(abortedDuringBackoff.ok, false);
 assert.equal(abortedDuringBackoff.code, 'aborted');
 assert.equal(abortedDuringBackoff.attempts, 1);
 assert.equal(abortBackoffCalls, 1);
 assert.equal(approveChecks, 1);
});

test('deduplicated requests enforce per-caller AbortSignal on cache hits and coalesced in-flight waits', async () => {
 const cacheFixture = createFixture();
 const warm = await cacheFixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-cache-abort' });
 assert.equal(warm.ok, true);
 assert.equal(cacheFixture.calls.status, 1);

 const preAborted = new AbortController();
 preAborted.abort();
 const cachedAbort = await cacheFixture.hub.getDeviceStatus('owner-sess', 'front-porch', {
  requestId: 'req-cache-abort',
  signal: preAborted.signal
 });
 assert.equal(cachedAbort.ok, false);
 assert.equal(cachedAbort.code, 'aborted');
 assert.equal(cachedAbort.deduplicated, undefined);
 assert.equal(cacheFixture.calls.status, 1);
 assert.equal(cacheFixture.audits.at(-1).code, 'aborted');

 const stillCached = await cacheFixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-cache-abort' });
 assert.equal(stillCached.ok, true);
 assert.equal(stillCached.deduplicated, true);
 assert.equal(cacheFixture.calls.status, 1);

 function createDeferredTransportFixture() {
  let pending = null;
  let calls = 0;
  let onStarted = null;
  const fixture = createFixture({
   timeoutMs: 5000,
   transport: {
    getStatus(_ctx, { signal }) {
     calls++;
     return new Promise((resolve, reject) => {
      pending = { resolve, reject, signal };
      signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { name: 'AbortError' })), { once: true });
      if (onStarted) {
       const cb = onStarted;
       onStarted = null;
       cb(pending);
      }
     });
    }
   }
  });
  return {
   fixture,
   getCalls: () => calls,
   waitForStart: () => (pending ? Promise.resolve(pending) : new Promise(resolve => { onStarted = resolve; })),
   clearPending: () => { pending = null; }
  };
 }

 {
  const d = createDeferredTransportFixture();
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = d.fixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-second-cancel', signal: ac1.signal });
  const p2 = d.fixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-second-cancel', signal: ac2.signal });
  const inflight = await d.waitForStart();

  ac2.abort();
  const r2 = await p2;
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'aborted');
  assert.equal(r2.deduplicated, undefined);
  assert.equal(inflight.signal.aborted, false);

  inflight.resolve({ online: true, observedAt: BASE_TIME });
  const r1 = await p1;
  assert.equal(r1.ok, true);
  assert.equal(r1.deduplicated, undefined);
  assert.equal(d.getCalls(), 1);
 }

 {
  const d = createDeferredTransportFixture();
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = d.fixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-first-cancel', signal: ac1.signal });
  const p2 = d.fixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-first-cancel', signal: ac2.signal });
  const inflight = await d.waitForStart();

  ac1.abort();
  const r1 = await p1;
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'aborted');
  assert.equal(r1.deduplicated, undefined);
  assert.equal(inflight.signal.aborted, false);

  inflight.resolve({ online: true, observedAt: BASE_TIME });
  const r2 = await p2;
  assert.equal(r2.ok, true);
  assert.equal(r2.deduplicated, true);
  assert.equal(d.getCalls(), 1);

  const cachedAfter = await d.fixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-first-cancel' });
  assert.equal(cachedAfter.ok, true);
  assert.equal(cachedAfter.deduplicated, true);
  assert.equal(d.getCalls(), 1);
 }

 {
  const d = createDeferredTransportFixture();
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = d.fixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-both-cancel', signal: ac1.signal });
  const p2 = d.fixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-both-cancel', signal: ac2.signal });
  const inflight = await d.waitForStart();

  ac1.abort();
  const r1 = await p1;
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'aborted');
  assert.equal(inflight.signal.aborted, false);

  ac2.abort();
  const r2 = await p2;
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'aborted');
  assert.equal(inflight.signal.aborted, true);

  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(
   d.fixture.audits.map(a => `${a.action}:${a.outcome}:${a.code}`),
   ['device.status:error:aborted', 'device.status:error:aborted']
  );

  d.clearPending();
  const p3 = d.fixture.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'req-both-cancel' });
  const freshInflight = await d.waitForStart();
  freshInflight.resolve({ online: true, observedAt: BASE_TIME });
  const r3 = await p3;
  assert.equal(r3.ok, true);
  assert.equal(r3.deduplicated, undefined);
  assert.equal(d.getCalls(), 2);
 }
});

test('persists event deduplication only for delivered events across limit slicing and within-batch duplicates', async () => {
 const batch = [
  { eventId: 'evt-4', type: 'motion_detected', occurredAt: BASE_TIME - 1_000, zone: 'porch' },
  { eventId: 'evt-4', type: 'motion_detected', occurredAt: BASE_TIME - 1_000, zone: 'porch' },
  { eventId: 'evt-3', type: 'person_detected', occurredAt: BASE_TIME - 2_000, zone: 'walkway' },
  { eventId: 'evt-2', type: 'motion_detected', occurredAt: BASE_TIME - 3_000, zone: 'porch' },
  { eventId: 'evt-2', type: 'motion_detected', occurredAt: BASE_TIME - 3_000, zone: 'porch' },
  { eventId: 'evt-1', type: 'motion_detected', occurredAt: BASE_TIME - 4_000, zone: 'porch' },
  { eventId: 'stale-2', type: 'motion_detected', occurredAt: BASE_TIME - 120_000, zone: 'porch' },
  { eventId: 'stale-2', type: 'motion_detected', occurredAt: BASE_TIME - 120_000, zone: 'porch' },
  { eventId: 'stale-1', type: 'motion_detected', occurredAt: BASE_TIME - 130_000, zone: 'porch' }
 ];
 const f = createFixture({
  transport: {
   async getEvents() { return batch; }
  }
 });

 const p1 = await f.hub.getEvents('owner-sess', 'front-porch', { limit: 2, includeStale: false });
 assert.equal(p1.ok, true);
 assert.deepEqual(p1.events.map(e => e.eventId), ['evt-4', 'evt-3']);
 assert.equal(p1.staleEvents, undefined);
 assert.equal(p1.staleCount, 2);
 assert.equal(p1.deduplicatedCount, 3);

 const p2 = await f.hub.getEvents('owner-sess', 'front-porch', { limit: 2, includeStale: true });
 assert.equal(p2.ok, true);
 assert.deepEqual(p2.events.map(e => e.eventId), ['evt-2', 'evt-1']);
 assert.deepEqual(p2.staleEvents.map(e => e.eventId), ['stale-2', 'stale-1']);
 assert.equal(p2.staleCount, 2);
 assert.equal(p2.deduplicatedCount, 5);

 const p3 = await f.hub.getEvents('owner-sess', 'front-porch', { limit: 2, includeStale: true });
 assert.equal(p3.ok, true);
 assert.equal(p3.events.length, 0);
 assert.equal(p3.staleEvents.length, 0);
 assert.equal(p3.staleCount, 0);
 assert.equal(p3.deduplicatedCount, 9);
});

test('sanitizes transport-provided model, firmware, zone, and eventId metadata against endpoint and credential leakage', async () => {
 const statusPayloads = [
  { online: true, model: 'http://192.168.1.40/cam', firmware: 'rtsp://admin:hunter2@192.168.1.40:554/stream', observedAt: BASE_TIME },
  { online: true, model: 'localhost', firmware: '192.168.1.40', observedAt: BASE_TIME },
  { online: true, model: 'admin:secret@cam.local', firmware: 'homeassistant.local', observedAt: BASE_TIME },
  { online: true, model: '  IP8M-T2599EW  ', firmware: '  V2.800.00AC000.0.R  ', observedAt: BASE_TIME }
 ];
 let statusIdx = 0;
 const f = createFixture({
  transport: {
   async getStatus() {
    return statusPayloads[statusIdx++];
   },
   async getEvents() {
    return [
     { type: 'motion_detected', occurredAt: BASE_TIME - 1_000, zone: 'http://192.168.1.40/cam' },
     { eventId: 'http://192.168.1.40/evt', type: 'person_detected', occurredAt: BASE_TIME - 2_000, zone: 'admin:hunter2@10.0.0.5' },
     { eventId: 'localhost', type: 'motion_detected', occurredAt: BASE_TIME - 3_000, zone: '192.168.1.40' },
     { eventId: 'evt-safe-1', type: 'motion_detected', occurredAt: BASE_TIME - 4_000, zone: 'homeassistant.local' },
     { type: 'motion_detected', occurredAt: BASE_TIME - 5_000, zone: '  front_porch  ' }
    ];
   }
  }
 });

 for (let i = 0; i < 3; i++) {
  const statusRes = await f.hub.getDeviceStatus('owner-sess', 'front-porch');
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.model, 'IP8M-T2599EW');
  assert.equal(statusRes.firmware, 'V2.800.00AC000.0.R');
  const serialized = JSON.stringify(statusRes);
  for (const forbidden of ['192.168', 'http://', 'rtsp://', 'hunter2', 'secret', 'homeassistant.local', 'localhost']) {
   assert.equal(serialized.includes(forbidden), false, `status leaked ${forbidden}`);
  }
 }

 const trimmedStatus = await f.hub.getDeviceStatus('owner-sess', 'front-porch');
 assert.equal(trimmedStatus.ok, true);
 assert.equal(trimmedStatus.model, 'IP8M-T2599EW');
 assert.equal(trimmedStatus.firmware, 'V2.800.00AC000.0.R');

 const eventsRes = await f.hub.getEvents('owner-sess', 'front-porch');
 assert.equal(eventsRes.ok, true);
 assert.deepEqual(eventsRes.events.map(e => ({ eventId: e.eventId, zone: e.zone })), [
  { eventId: `motion_detected:${BASE_TIME - 1_000}:default`, zone: 'default' },
  { eventId: `person_detected:${BASE_TIME - 2_000}:default`, zone: 'default' },
  { eventId: `motion_detected:${BASE_TIME - 3_000}:default`, zone: 'default' },
  { eventId: 'evt-safe-1', zone: 'default' },
  { eventId: `motion_detected:${BASE_TIME - 5_000}:front_porch`, zone: 'front_porch' }
 ]);
 const serializedEvents = JSON.stringify(eventsRes);
 for (const forbidden of ['192.168', '10.0.0.5', 'http://', 'hunter2', 'homeassistant.local', 'localhost']) {
  assert.equal(serializedEvents.includes(forbidden), false, `events leaked ${forbidden}`);
 }
});

test('validates snapshot and live stream media URLs independently of control transport', async () => {
 let snapUrl = 'http://10.0.0.55:8080/snapshots/frame-1.jpg';
 const rtspSnapFix = createFixture({
  devices: [
   {
    id: 'rtsp-bridge-cam',
    label: 'RTSP Bridge Cam',
    room: 'owner',
    transport: 'rtsp',
    endpoint: 'rtsp://10.0.0.55:554/cam/realmonitor',
    capabilities: [AMCREST_CAPABILITIES.STATUS, AMCREST_CAPABILITIES.SNAPSHOT, AMCREST_CAPABILITIES.LIVE_STREAM],
    streamProtocols: ['mjpeg'],
    mjpegSupported: true
   }
  ],
  authorizeAccess: async () => true,
  verifyDeviceApproval: async () => true,
  transport: {
   async captureSnapshot() {
    return {
     mediaId: 'snap-rtsp-1',
     contentType: 'image/jpeg',
     byteLength: 16384,
     capturedAt: BASE_TIME,
     localUrl: snapUrl
    };
   },
   async openLiveStream() {
    return {
     streamId: 'mjpeg-1',
     expiresAt: BASE_TIME + 30_000,
     localUrl: 'http://10.0.0.55:8080/mjpeg/stream'
    };
   }
  }
 });

 const snapOk = await rtspSnapFix.hub.captureSnapshot('owner-sess', 'rtsp-bridge-cam');
 assert.equal(snapOk.ok, true);
 assert.equal(snapOk.localOnly, true);
 assert.equal(snapOk.aiTransferPermitted, false);
 assert.equal(JSON.stringify(snapOk).includes('10.0.0.55'), false);

 for (const badUrl of [
  'https://evil.example/snap.jpg',
  'http://admin:secret@10.0.0.55:8080/snapshots/frame-1.jpg',
  'rtsp://10.0.0.55:554/cam/realmonitor'
 ]) {
  snapUrl = badUrl;
  const rejected = await rtspSnapFix.hub.captureSnapshot('owner-sess', 'rtsp-bridge-cam');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'non_local_endpoint');
 }

 const mjpegOnRtsp = await rtspSnapFix.hub.openLiveStream('owner-sess', 'rtsp-bridge-cam', { protocol: 'mjpeg' });
 assert.equal(mjpegOnRtsp.ok, true);
 assert.equal(mjpegOnRtsp.protocol, 'mjpeg');
 assert.equal(JSON.stringify(mjpegOnRtsp).includes('10.0.0.55'), false);

 let onvifStreamUrl = 'rtsp://192.168.1.42:554/cam/realmonitor';
 const onvifFix = createFixture({
  devices: [
   {
    id: 'patio-onvif',
    label: 'Patio ONVIF',
    room: 'parents',
    transport: 'onvif',
    endpoint: 'http://192.168.1.42:80/onvif/device_service',
    capabilities: [AMCREST_CAPABILITIES.STATUS, AMCREST_CAPABILITIES.LIVE_STREAM],
    streamProtocols: ['onvif'],
    mjpegSupported: false
   }
  ],
  authorizeAccess: async () => true,
  verifyDeviceApproval: async () => true,
  transport: {
   async openLiveStream() {
    return {
     streamId: 'onvif-rtsp-1',
     expiresAt: BASE_TIME + 30_000,
     localUrl: onvifStreamUrl
    };
   }
  }
 });

 const onvifRtsp = await onvifFix.hub.openLiveStream('owner-sess', 'patio-onvif', { protocol: 'onvif' });
 assert.equal(onvifRtsp.ok, true);
 assert.equal(onvifRtsp.protocol, 'onvif');
 assert.equal(onvifRtsp.localOnly, true);
 assert.equal(JSON.stringify(onvifRtsp).includes('192.168.1.42'), false);
 assert.equal(JSON.stringify(onvifRtsp).includes('rtsp://'), false);
 assert.equal(JSON.stringify(onvifFix.audits).includes('192.168.1.42'), false);

 for (const badStreamUrl of [
  'rtsp://8.8.8.8:554/cam/realmonitor',
  'rtsp://admin:secret@192.168.1.42:554/cam/realmonitor',
  'https://evil.example/onvif/stream'
 ]) {
  onvifStreamUrl = badStreamUrl;
  const rejected = await onvifFix.hub.openLiveStream('owner-sess', 'patio-onvif', { protocol: 'onvif' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'non_local_endpoint');
 }
});

test('openLiveStream rejects supplied expired or invalid expiresAt and defaults only when omitted', async () => {
 let nextPayload = { streamId: 'stream-default' };
 const f = createFixture({
  transport: {
   async openLiveStream() {
    return nextPayload;
   }
  }
 });

 const defaulted = await f.hub.openLiveStream('owner-sess', 'front-porch');
 assert.equal(defaulted.ok, true);
 assert.equal(defaulted.expiresAt, BASE_TIME + 60_000);

 nextPayload = { streamId: 'stream-valid', expiresAt: BASE_TIME + 15_000 };
 const explicit = await f.hub.openLiveStream('owner-sess', 'front-porch');
 assert.equal(explicit.ok, true);
 assert.equal(explicit.expiresAt, BASE_TIME + 15_000);

 for (const expired of [BASE_TIME, BASE_TIME - 1000]) {
  nextPayload = { streamId: 'stream-dead', expiresAt: expired };
  const res = await f.hub.openLiveStream('owner-sess', 'front-porch');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'stream_expired');
 }

 // Supplied non-integer expiresAt fails closed with invalid_transport_response.
 for (const invalid of ['soon', null, Number.NaN, BASE_TIME + 10.5]) {
  nextPayload = { streamId: 'stream-bad-exp', expiresAt: invalid };
  const res = await f.hub.openLiveStream('owner-sess', 'front-porch');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'invalid_transport_response');
 }

 assert.deepEqual(
  f.audits.slice(-6).map(a => `${a.action}:${a.outcome}:${a.code}`),
  [
   'device.live_stream:error:stream_expired',
   'device.live_stream:error:stream_expired',
   'device.live_stream:error:invalid_transport_response',
   'device.live_stream:error:invalid_transport_response',
   'device.live_stream:error:invalid_transport_response',
   'device.live_stream:error:invalid_transport_response'
  ]
 );
});

test('rechecks member identity and authorization after AI consent verification and keeps consent burned on denial', async () => {
 // 1. Owner approval revoked while verifyAiMediaConsent is pending.
 let verifierCalls = 0;
 let f;
 f = createFixture({
  verifyAiMediaConsent: async () => {
   verifierCalls++;
   f.approvedDevices.delete('front-porch');
   return true;
  }
 });
 const revokedApproval = await f.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-revoke-approval',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'signed'
 });
 assert.equal(revokedApproval.ok, false);
 assert.equal(revokedApproval.code, 'device_unapproved');
 assert.equal(verifierCalls, 1);

 // Re-approving device still cannot replay the burned consentId.
 f.approvedDevices.add('front-porch');
 const replayRevoked = await f.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-revoke-approval',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'signed'
 });
 assert.equal(replayRevoked.ok, false);
 assert.equal(replayRevoked.code, 'consent_replayed');
 assert.equal(verifierCalls, 1);

 // 2. Member identity changes for the session while verifyAiMediaConsent is pending
 // (must short-circuit before downstream authorizeAccess/verifyDeviceApproval for the new member).
 let currentMember = { id: 'owner-1', role: 'owner' };
 let identityCalls = 0;
 let identityAuthzCalls = 0;
 let identityApprovalCalls = 0;
 const identityFix = createFixture({
  resolveMember: async () => currentMember,
  authorizeAccess: async () => { identityAuthzCalls++; return true; },
  verifyDeviceApproval: async () => { identityApprovalCalls++; return true; },
  verifyAiMediaConsent: async () => {
   identityCalls++;
   currentMember = { id: 'owner-2', role: 'owner' };
   return true;
  }
 });
 const changedIdentity = await identityFix.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-changed-member',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'signed'
 });
 assert.equal(changedIdentity.ok, false);
 assert.equal(changedIdentity.code, 'unauthorized_member');
 assert.equal(identityCalls, 1);
 assert.equal(identityAuthzCalls, 1);
 assert.equal(identityApprovalCalls, 1);
 assert.equal(identityFix.audits.at(-1).code, 'unauthorized_member');

 // Replaying the burned consentId fails as replayed even if member identity is restored.
 currentMember = { id: 'owner-1', role: 'owner' };
 const replayChanged = await identityFix.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-changed-member',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'signed'
 });
 assert.equal(replayChanged.ok, false);
 assert.equal(replayChanged.code, 'consent_replayed');
 assert.equal(identityCalls, 1);

 // 3. Capability grant revoked while verifyAiMediaConsent is pending.
 let grantCalls = 0;
 let grantFix;
 grantFix = createFixture({
  verifyAiMediaConsent: async () => {
   grantCalls++;
   grantFix.grants.delete('owner-1:front-porch:snapshot');
   return true;
  }
 });
 const revokedGrant = await grantFix.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-revoke-grant',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'signed'
 });
 assert.equal(revokedGrant.ok, false);
 assert.equal(revokedGrant.code, 'capability_denied');
 assert.equal(grantCalls, 1);

 grantFix.grants.add('owner-1:front-porch:snapshot');
 const replayGrant = await grantFix.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-revoke-grant',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'signed'
 });
 assert.equal(replayGrant.ok, false);
 assert.equal(replayGrant.code, 'consent_replayed');
 assert.equal(grantCalls, 1);

 // 4. Session revoked while verifyAiMediaConsent is pending.
 let activeMember = { id: 'owner-1', role: 'owner' };
 let sessionCalls = 0;
 const sessionFix = createFixture({
  resolveMember: async () => activeMember,
  verifyAiMediaConsent: async () => {
   sessionCalls++;
   activeMember = null;
   return true;
  }
 });
 const revokedSession = await sessionFix.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-revoke-session',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'signed'
 });
 assert.equal(revokedSession.ok, false);
 assert.equal(revokedSession.code, 'unauthorized_member');
 assert.equal(sessionCalls, 1);

 activeMember = { id: 'owner-1', role: 'owner' };
 const replaySession = await sessionFix.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-revoke-session',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 30_000,
  confirmation: 'signed'
 });
 assert.equal(replaySession.ok, false);
 assert.equal(replaySession.code, 'consent_replayed');
 assert.equal(sessionCalls, 1);

 // 5. Expiry during post-verification recheck denies and keeps burned ID retained on denial.
 let approveCheckCount = 0;
 let lateRecheckFix;
 lateRecheckFix = createFixture({
  verifyDeviceApproval: async ({ deviceId }) => {
   approveCheckCount++;
   if (approveCheckCount === 2) {
    lateRecheckFix.advance(5_000);
    return false;
   }
   return lateRecheckFix.approvedDevices.has(deviceId);
  },
  verifyAiMediaConsent: async () => true
 });
 const lateRevoked = await lateRecheckFix.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-late-recheck-deny',
  purpose: 'Check porch',
  expiresAt: BASE_TIME + 5_000,
  confirmation: 'signed'
 });
 assert.equal(lateRevoked.ok, false);
 assert.equal(lateRevoked.code, 'device_unapproved');

 const replayAfterLateDeny = await lateRecheckFix.hub.authorizeAiMediaExport('owner-sess', {
  deviceId: 'front-porch',
  capability: AMCREST_CAPABILITIES.SNAPSHOT,
  mediaId: 'snap-1',
  provider: 'synthetic-ai',
  consentId: 'consent-late-recheck-deny',
  purpose: 'Retry after late denial',
  expiresAt: lateRecheckFix.now() + 30_000,
  confirmation: 'signed'
 });
 assert.equal(replayAfterLateDeny.ok, false);
 assert.equal(replayAfterLateDeny.code, 'consent_replayed');
});

test('getDeviceStatus defaults observedAt only when omitted and rejects malformed or negative timestamps', async () => {
 let nextStatus = { online: true };
 const f = createFixture({
  transport: {
   async getStatus() { return nextStatus; }
  }
 });

 // Omitted observedAt defaults to current clock time.
 const defaulted = await f.hub.getDeviceStatus('owner-sess', 'front-porch');
 assert.equal(defaulted.ok, true);
 assert.equal(defaulted.observedAt, BASE_TIME);
 assert.equal(defaulted.freshness, 'fresh');

 // Malformed or negative supplied observedAt fails closed with invalid_timestamp.
 for (const badObservedAt of ['2026-12-06T00:00:00Z', null, Number.NaN, -1, BASE_TIME + 0.5]) {
  nextStatus = { online: true, observedAt: badObservedAt };
  const res = await f.hub.getDeviceStatus('owner-sess', 'front-porch');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'invalid_timestamp');
 }
});

test('getEvents drops IPv6 addresses and localhost in event type before constructing fallback eventId', async () => {
 const f = createFixture({
  transport: {
   async getEvents() {
    return [
     { type: 'fd00:1234::10', occurredAt: BASE_TIME - 1_000, zone: 'porch' },
     { type: '::1', occurredAt: BASE_TIME - 2_000, zone: 'porch' },
     { type: 'localhost', occurredAt: BASE_TIME - 3_000, zone: 'porch' },
     { type: 'motion_detected', occurredAt: BASE_TIME - 4_000, zone: 'porch' }
    ];
   }
  }
 });

 const res = await f.hub.getEvents('owner-sess', 'front-porch');
 assert.equal(res.ok, true);
 assert.equal(res.droppedCount, 3);
 assert.equal(res.events.length, 1);
 assert.equal(res.events[0].type, 'motion_detected');
 const serialized = JSON.stringify(res);
 for (const forbidden of ['fd00:1234::10', '::1', 'localhost']) {
  assert.equal(serialized.includes(forbidden), false, `events leaked ${forbidden}`);
 }
});

test('retry backoff rejects changed member identity across status, events, and snapshot reads', async () => {
 for (const [name, invoke] of [
  ['status', hub => hub.getDeviceStatus('owner-sess', 'front-porch')],
  ['events', hub => hub.getEvents('owner-sess', 'front-porch')],
  ['snapshot', hub => hub.captureSnapshot('owner-sess', 'front-porch')]
 ]) {
  let calls = 0;
  let currentMember = { id: 'owner-1', role: 'owner' };
  const f = createFixture({
   maxRetries: 1,
   retryDelayMs: 1,
   resolveMember: async () => currentMember,
   authorizeAccess: async () => true,
   verifyDeviceApproval: async () => true,
   sleep: async () => { currentMember = { id: 'owner-2', role: 'owner' }; },
   transport: {
    async getStatus() { calls++; throw Object.assign(Error('reset'), { code: 'ECONNRESET' }); },
    async getEvents() { calls++; throw Object.assign(Error('reset'), { code: 'ECONNRESET' }); },
    async captureSnapshot() { calls++; throw Object.assign(Error('reset'), { code: 'ECONNRESET' }); }
   }
  });
  const res = await invoke(f.hub);
  assert.equal(res.ok, false, `expected ${name} retry to deny changed member`);
  assert.equal(res.code, 'unauthorized_member', `wrong code for ${name}`);
  assert.equal(calls, 1, `expected ${name} to stop before retrying under changed member`);
 }
});

test('coalesced waiters reauthorize each session and member identity independently before receiving shared success', async () => {
 // Two sessions for owner-1 coalesce on the same requestId; revoking session B during backoff
 // still lets session A succeed while session B is independently denied.
 let snapAttempts = 0;
 let sessBState = { id: 'owner-1', role: 'owner' };
 let releaseRetry;
 const retryGate = new Promise(resolve => { releaseRetry = resolve; });
 const f = createFixture({
  maxRetries: 1,
  retryDelayMs: 1,
  resolveMember: async session => {
   if (session === 'owner-sess-a') return { id: 'owner-1', role: 'owner' };
   if (session === 'owner-sess-b') return sessBState;
   return null;
  },
  authorizeAccess: async () => true,
  verifyDeviceApproval: async () => true,
  sleep: async () => {
   sessBState = null;
   await retryGate;
  },
  transport: {
   async captureSnapshot() {
    snapAttempts++;
    if (snapAttempts === 1) throw Object.assign(Error('reset'), { code: 'ECONNRESET' });
    return { mediaId: 'snap-shared', contentType: 'image/jpeg', byteLength: 2048, capturedAt: BASE_TIME };
   }
  }
 });

 const pA = f.hub.captureSnapshot('owner-sess-a', 'front-porch', { requestId: 'shared-snap-1' });
 const pB = f.hub.captureSnapshot('owner-sess-b', 'front-porch', { requestId: 'shared-snap-1' });
 releaseRetry();
 const [resA, resB] = await Promise.all([pA, pB]);
 assert.equal(snapAttempts, 2);
 assert.equal(resA.ok, true);
 assert.equal(resA.mediaId, 'snap-shared');
 assert.equal(resB.ok, false);
 assert.equal(resB.code, 'unauthorized_member');

 // Also verify changed member identity on coalesced second session with AbortSignal is denied independently.
 let sessDState = { id: 'owner-1', role: 'owner' };
 let resolvePending;
 const f2 = createFixture({
  resolveMember: async session => {
   if (session === 'owner-sess-c') return { id: 'owner-1', role: 'owner' };
   if (session === 'owner-sess-d') return sessDState;
   return null;
  },
  authorizeAccess: async () => true,
  verifyDeviceApproval: async () => true,
  transport: {
   getEvents() {
    return new Promise(resolve => {
     resolvePending = () => resolve([{ eventId: 'evt-shared', type: 'motion_detected', occurredAt: BASE_TIME - 1000 }]);
    });
   }
  }
 });
 const acC = new AbortController();
 const acD = new AbortController();
 const pC = f2.hub.getEvents('owner-sess-c', 'front-porch', { requestId: 'shared-evt-1', signal: acC.signal });
 const pD = f2.hub.getEvents('owner-sess-d', 'front-porch', { requestId: 'shared-evt-1', signal: acD.signal });
 await new Promise(resolve => setTimeout(resolve, 5));
 sessDState = { id: 'owner-2', role: 'owner' };
 resolvePending();
 const [resC, resD] = await Promise.all([pC, pD]);
 assert.equal(resC.ok, true);
 assert.equal(resD.ok, false);
 assert.equal(resD.code, 'unauthorized_member');
});

test('rechecks authorization before delivery for single-caller reads and live streams, and honors abort during delivery recheck', async () => {
 // 1. Unkeyed status/events/snapshot and lone keyed status reject when revoked during transport await.
 for (const mode of ['unkeyed-status', 'keyed-lone-status', 'unkeyed-events', 'unkeyed-snapshot', 'live-stream']) {
  let approved = true;
  const f = createFixture({
   verifyDeviceApproval: async () => approved,
   transport: {
    async getStatus() {
     approved = false;
     return { online: true, observedAt: BASE_TIME };
    },
    async getEvents() {
     approved = false;
     return [{ eventId: 'evt-revoked', type: 'motion_detected', occurredAt: BASE_TIME - 1000 }];
    },
    async captureSnapshot() {
     approved = false;
     return { mediaId: 'snap-revoked', contentType: 'image/jpeg', byteLength: 1024, capturedAt: BASE_TIME };
    },
    async openLiveStream() {
     approved = false;
     return { streamId: 'stream-revoked', expiresAt: BASE_TIME + 30_000 };
    }
   }
  });
  let res;
  if (mode === 'unkeyed-status') res = await f.hub.getDeviceStatus('owner-sess', 'front-porch');
  else if (mode === 'keyed-lone-status') res = await f.hub.getDeviceStatus('owner-sess', 'front-porch', { requestId: 'lone-req-1' });
  else if (mode === 'unkeyed-events') res = await f.hub.getEvents('owner-sess', 'front-porch');
  else if (mode === 'unkeyed-snapshot') res = await f.hub.captureSnapshot('owner-sess', 'front-porch');
  else res = await f.hub.openLiveStream('owner-sess', 'front-porch');
  assert.equal(res.ok, false, `expected ${mode} to fail after mid-flight revocation`);
  assert.equal(res.code, 'device_unapproved', `expected device_unapproved for ${mode}`);
  if (mode === 'live-stream') {
   assert.equal(f.audits.some(a => a.action === 'device.live_stream' && a.outcome === 'allowed'), false);
  }
 }

 // 2. Aborting a coalesced caller while delivery-time resolveMember recheck is pending returns aborted.
 let transportDone = false;
 let releaseDeliveryAuth;
 let enteredDeliveryAuth;
 const enteredDeliveryAuthPromise = new Promise(r => { enteredDeliveryAuth = r; });
 const abortFixture = createFixture({
  resolveMember: async session => {
   if (session === 'owner-sess-b' && transportDone) {
    enteredDeliveryAuth();
    await new Promise(r => { releaseDeliveryAuth = r; });
   }
   return { id: 'owner-1', role: 'owner' };
  },
  authorizeAccess: async () => true,
  verifyDeviceApproval: async () => true,
  transport: {
   async getStatus() {
    await new Promise(r => setTimeout(r, 5));
    transportDone = true;
    return { online: true, observedAt: BASE_TIME };
   }
  }
 });
 const acA = new AbortController();
 const acB = new AbortController();
 const pA = abortFixture.hub.getDeviceStatus('owner-sess-a', 'front-porch', { requestId: 'req-deliver-abort', signal: acA.signal });
 const pB = abortFixture.hub.getDeviceStatus('owner-sess-b', 'front-porch', { requestId: 'req-deliver-abort', signal: acB.signal });
 await enteredDeliveryAuthPromise;
 acB.abort();
 releaseDeliveryAuth();
 const [resA, resB] = await Promise.all([pA, pB]);
 assert.equal(resA.ok, true);
 assert.equal(resB.ok, false);
 assert.equal(resB.code, 'aborted');

 // 3. Aborting an unkeyed caller or live stream during delivery-time recheck also returns aborted.
 for (const kind of ['unkeyed', 'stream']) {
  let done = false;
  let releaseRecheck;
  let enteredRecheck;
  const enteredRecheckPromise = new Promise(r => { enteredRecheck = r; });
  const fix = createFixture({
   resolveMember: async () => {
    if (done) {
     enteredRecheck();
     await new Promise(r => { releaseRecheck = r; });
    }
    return { id: 'owner-1', role: 'owner' };
   },
   authorizeAccess: async () => true,
   verifyDeviceApproval: async () => true,
   transport: {
    async getStatus() {
     done = true;
     return { online: true, observedAt: BASE_TIME };
    },
    async openLiveStream() {
     done = true;
     return { streamId: 'stream-abort-1', expiresAt: BASE_TIME + 30_000 };
    }
   }
  });
  const ac = new AbortController();
  const p = kind === 'unkeyed'
   ? fix.hub.getDeviceStatus('owner-sess', 'front-porch', { signal: ac.signal })
   : fix.hub.openLiveStream('owner-sess', 'front-porch', { signal: ac.signal });
  await enteredRecheckPromise;
  ac.abort();
  releaseRecheck();
  const res = await p;
  assert.equal(res.ok, false);
  assert.equal(res.code, 'aborted');
 }
});
