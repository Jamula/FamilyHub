import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDERS,
  NEST_SDM_TRAIT_MAP,
  SUPPORTED_TRAITS,
  SUPPORTED_COMMANDS,
  normalizeNestDevice,
  createHomeHubNestAdapter
} from '../src/home-hub/nest.js';

const BASE_TIME = 1_796_000_000_000;

function thermostatFixture(overrides = {}) {
  return {
    id: 'nest-thermostat-living',
    provider: PROVIDERS.NEST_SDM,
    model: 'Nest Learning Thermostat (3rd gen)',
    category: 'thermostat',
    room: 'family',
    lastSeenAt: BASE_TIME - 5000,
    traits: {
      'sdm.devices.traits.Info': { customName: 'Living Room Thermostat', internalToken: 'secret-tok' },
      'sdm.devices.traits.Connectivity': { status: 'ONLINE' },
      'sdm.devices.traits.Temperature': { ambientTemperatureCelsius: 21.5 },
      'sdm.devices.traits.Humidity': { ambientHumidityPercent: 44 },
      'sdm.devices.traits.ThermostatMode': { mode: 'HEAT', availableModes: ['HEAT', 'COOL', 'HEATCOOL', 'OFF'] },
      'sdm.devices.traits.ThermostatHvac': { status: 'HEATING' },
      'sdm.devices.traits.ThermostatEco': { mode: 'OFF', heatCelsius: 15, coolCelsius: 26 },
      'sdm.devices.traits.ThermostatTemperatureSetpoint': { heatCelsius: 21, coolCelsius: 25 },
      'sdm.devices.traits.Fan': { timerMode: 'OFF', timerTimeout: '2026-12-06T23:00:00Z' },
      'sdm.devices.traits.UnknownFutureTrait': { raw: 'ignored' }
    },
    ...overrides
  };
}

function basicThermostat2020Fixture() {
  return {
    id: 'nest-thermostat-2020',
    provider: PROVIDERS.NEST_SDM,
    model: 'Nest Thermostat (2020)',
    category: 'thermostat',
    room: 'parents',
    lastSeenAt: BASE_TIME - 2000,
    traits: {
      'sdm.devices.traits.Connectivity': { status: 'ONLINE' },
      'sdm.devices.traits.Temperature': { ambientTemperatureCelsius: 20.0 },
      'sdm.devices.traits.ThermostatMode': { mode: 'HEAT', availableModes: ['HEAT', 'OFF'] },
      'sdm.devices.traits.ThermostatTemperatureSetpoint': { heatCelsius: 19.5 }
    }
  };
}

function cameraFixture(overrides = {}) {
  return {
    id: 'nest-cam-porch',
    provider: PROVIDERS.NEST_SDM,
    model: 'Nest Cam (battery)',
    category: 'camera',
    room: 'exterior',
    lastSeenAt: BASE_TIME - 1000,
    traits: {
      'sdm.devices.traits.Info': { customName: 'Front Porch' },
      'sdm.devices.traits.Connectivity': { status: 'ONLINE' },
      'sdm.devices.traits.CameraLiveStream': {
        rtspUrl: 'rtsps://private.example/stream?token=TOPSECRET',
        streamToken: 'live-secret-token',
        offerSdp: 'v=0 private-sdp'
      },
      'sdm.devices.traits.CameraEventImage': {
        imageUrl: 'https://private.example/snapshot.jpg?key=TOPSECRET',
        token: 'img-secret-token'
      },
      'sdm.devices.traits.CameraMotion': {},
      'sdm.devices.traits.CameraPerson': {}
    },
    ...overrides
  };
}

function privateCameraFixture() {
  return cameraFixture({
    id: 'nest-cam-parents',
    room: 'private',
    traits: {
      'sdm.devices.traits.Info': { customName: 'Parents Office' },
      'sdm.devices.traits.Connectivity': { status: 'ONLINE' },
      'sdm.devices.traits.CameraLiveStream': { rtspUrl: 'rtsps://private.example/parents' },
      'sdm.devices.traits.CameraEventImage': { imageUrl: 'https://private.example/parents.jpg' }
    }
  });
}

function alexaBridgeFixture() {
  return {
    id: 'ha-alexa-kitchen',
    provider: PROVIDERS.HOME_ASSISTANT_ALEXA,
    model: 'Home Assistant Alexa Bridge',
    category: 'voice_bridge',
    room: 'family',
    lastSeenAt: BASE_TIME - 1000,
    supportedTraits: ['connectivity', 'alexa_routine', 'alexa_announcement'],
    traits: {
      connectivity: { status: 'ONLINE' }
    }
  };
}

function createHarness(overrides = {}) {
  let clock = BASE_TIME;
  const devices = new Map([
    ['nest-thermostat-living', thermostatFixture()],
    ['nest-thermostat-2020', basicThermostat2020Fixture()],
    ['nest-cam-porch', cameraFixture()],
    ['nest-cam-parents', privateCameraFixture()],
    ['ha-alexa-kitchen', alexaBridgeFixture()]
  ]);
  const calls = { list: 0, get: 0, execute: 0, media: 0, sleeps: [] };
  const auditLogs = [];

  const members = {
    'sess-owner': { id: 'owner-1', role: 'owner' },
    'sess-parent': { id: 'parent-1', role: 'parent' },
    'sess-child': { id: 'child-1', role: 'child' },
    'sess-ai': { id: 'ai-agent-1', role: 'parent', isAi: true }
  };

  const provider = {
    async listDevices() {
      calls.list++;
      return [...devices.values()];
    },
    async getDevice(id) {
      calls.get++;
      return devices.get(id) ?? null;
    },
    async executeCommand() {
      calls.execute++;
      return { ok: true, internalSecret: 'never-expose' };
    },
    async getMedia({ deviceId, mediaKind }) {
      calls.media++;
      return {
        handleId: `media-${deviceId}-${mediaKind}-${calls.media}`,
        expiresAt: clock + 60_000,
        streamUrl: 'rtsps://must-never-appear-in-audit'
      };
    },
    ...(overrides.provider || {})
  };

  const adapter = createHomeHubNestAdapter({
    enabled: true,
    alexaBridgeEnabled: false,
    provider,
    authenticate: async s => members[s] ?? null,
    authorizeDevice: async ({ member, device, action }) => {
      if (member.role === 'owner') return true;
      if (member.role === 'parent') return device.room !== 'private';
      if (member.role === 'child') return device.room === 'family' && action === 'read';
      return false;
    },
    verifyApproval: async ({ approval, device, command, requestId }) =>
      approval?.approved === true &&
      approval?.deviceId === device.id &&
      approval?.command === command &&
      approval?.requestId === requestId,
    verifyMediaConsent: async ({ consent, device, mediaKind }) =>
      consent?.ownerApproved === true &&
      consent?.deviceId === device.id &&
      consent?.mediaKind === mediaKind,
    audit: async rec => {
      auditLogs.push(rec);
    },
    now: () => clock,
    sleep: async (ms, signal) => {
      calls.sleeps.push(ms);
      if (signal?.aborted) throw Object.assign(Error('Cancelled'), { code: 'cancelled', preDispatch: true });
    },
    timeoutMs: 200,
    maxRetries: 2,
    retryDelayMs: 10,
    ...overrides.options
  });

  return {
    adapter,
    devices,
    calls,
    auditLogs,
    setClock: v => {
      clock = v;
    },
    advance: ms => {
      clock += ms;
    }
  };
}

test('default-off adapter fails closed without invoking host callbacks or provider', async () => {
  const boom = () => {
    throw Error('must not be invoked while disabled');
  };
  const adapter = createHomeHubNestAdapter({
    provider: { listDevices: boom, getDevice: boom, executeCommand: boom, getMedia: boom },
    authenticate: boom,
    authorizeDevice: boom,
    verifyApproval: boom,
    verifyMediaConsent: boom,
    audit: boom
  });

  assert.equal(adapter.isEnabled(), false);
  const caps = adapter.capabilities();
  assert.equal(caps.enabled, false);
  assert.equal(caps.alexaBridgeEnabled, false);
  assert.deepEqual(caps.providers, []);
  assert.deepEqual(caps.supportedCommands, []);
  assert.equal(caps.mediaRequiresAiConsent, true);

  for (const res of await Promise.all([
    adapter.listDevices('sess-owner'),
    adapter.getDeviceStatus('sess-owner', { deviceId: 'nest-thermostat-living' }),
    adapter.executeControl('sess-owner', {
      deviceId: 'nest-thermostat-living',
      command: 'thermostat.set_mode',
      params: { mode: 'HEAT' },
      requestId: 'req-1'
    }),
    adapter.requestCameraMedia('sess-owner', {
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      requestId: 'req-2'
    }),
    adapter.ingestEvent({
      eventId: 'evt-1',
      deviceId: 'nest-thermostat-living',
      trait: 'temperature',
      timestamp: BASE_TIME
    })
  ])) {
    assert.equal(res.ok, false);
    assert.equal(res.code, 'disabled');
  }
});

test('configuration validation rejects malformed options fail-closed', () => {
  const validBase = {
    enabled: true,
    provider: { listDevices: () => [], getDevice: () => null, executeCommand: () => ({}) },
    authenticate: () => null,
    authorizeDevice: () => false,
    verifyApproval: () => false
  };
  assert.throws(() => createHomeHubNestAdapter({ enabled: 'true' }), /Invalid Home Hub Nest configuration/);
  assert.throws(() => createHomeHubNestAdapter({ alexaBridgeEnabled: 1 }), /Invalid Home Hub Nest configuration/);
  assert.throws(() => createHomeHubNestAdapter({ ...validBase, provider: null }), /Invalid Home Hub Nest configuration/);
  assert.throws(() => createHomeHubNestAdapter({ ...validBase, provider: { ...validBase.provider, getMedia: 'nope' } }), /Invalid Home Hub Nest configuration/);
  assert.throws(() => createHomeHubNestAdapter({ ...validBase, authenticate: null }), /Invalid Home Hub Nest configuration/);
  assert.throws(() => createHomeHubNestAdapter({ ...validBase, verifyMediaConsent: 'bad' }), /Invalid Home Hub Nest configuration/);
  assert.throws(() => createHomeHubNestAdapter({ ...validBase, audit: 'bad' }), /Invalid Home Hub Nest configuration/);
  assert.throws(() => createHomeHubNestAdapter({ ...validBase, timeoutMs: 10 }), /Invalid Home Hub Nest configuration/);
  assert.throws(() => createHomeHubNestAdapter({ ...validBase, maxRetries: 9 }), /Invalid Home Hub Nest configuration/);
  assert.throws(() => createHomeHubNestAdapter({ ...validBase, retryDelayMs: -1 }), /Invalid Home Hub Nest configuration/);
  assert.throws(() => createHomeHubNestAdapter({ ...validBase, maxEventAgeMs: 100 }), /Invalid Home Hub Nest configuration/);
  assert.throws(() => createHomeHubNestAdapter({ ...validBase, maxFutureSkewMs: -5 }), /Invalid Home Hub Nest configuration/);
  assert.throws(() => createHomeHubNestAdapter({ ...validBase, store: {} }), /Invalid Home Hub Nest configuration/);
});

test('normalizeNestDevice strips secrets, stream URLs, tokens, and unknown traits', () => {
  assert.equal(NEST_SDM_TRAIT_MAP['sdm.devices.traits.Temperature'], 'temperature');
  assert.equal(Object.getPrototypeOf(NEST_SDM_TRAIT_MAP), null);
  assert.equal(NEST_SDM_TRAIT_MAP.constructor, undefined);
  assert.equal(NEST_SDM_TRAIT_MAP.toString, undefined);
  assert.ok(SUPPORTED_TRAITS.includes('camera_live_stream'));
  assert.ok(Object.hasOwn(SUPPORTED_COMMANDS, 'thermostat.set_range'));

  const cam = normalizeNestDevice(cameraFixture());
  const serialized = JSON.stringify(cam);
  assert.doesNotMatch(serialized, /TOPSECRET|rtsps:\/\/|private-sdp|live-secret-token|img-secret-token/);
  assert.deepEqual(cam.traits.camera_live_stream, {
    available: true,
    mediaRedacted: true,
    requiresExplicitConsent: true
  });
  assert.deepEqual(cam.traits.camera_event_image, {
    available: true,
    mediaRedacted: true,
    requiresExplicitConsent: true
  });

  const therm = normalizeNestDevice(thermostatFixture());
  assert.equal(therm.traits.info.customName, 'Living Room Thermostat');
  assert.equal(therm.traits.temperature.ambientTemperatureCelsius, 21.5);
  assert.equal(therm.traits.humidity.ambientHumidityPercent, 44);
  assert.equal(therm.traits.thermostat_hvac.status, 'HEATING');
  assert.equal(therm.traits.thermostat_eco.mode, 'OFF');
  assert.equal(therm.traits.fan.timerMode, 'OFF');
  assert.equal('internalToken' in therm.traits.info, false);
  assert.equal(therm.supportedTraits.includes('UnknownFutureTrait'), false);

  // Sparse / malformed trait values degrade safely without throwing
  const sparse = normalizeNestDevice({
    id: 'dev-sparse',
    room: 'family',
    traits: {
      info: { customName: '  ' },
      connectivity: { status: 'WEIRD' },
      temperature: { ambientTemperatureCelsius: NaN },
      humidity: 'bad',
      thermostat_mode: { mode: 'BAD' },
      thermostat_hvac: { status: 'BAD' },
      thermostat_eco: {},
      thermostat_setpoint: {},
      fan: {}
    }
  });
  assert.equal(sparse.model, 'unknown');
  assert.equal(sparse.traits.connectivity.status, 'UNKNOWN');

  // Unsafe strings in customName, fan.timerTimeout, model, and category are stripped or fall back to unknown
  const unsafeLabels = normalizeNestDevice({
    id: 'dev-unsafe-labels',
    room: 'family',
    model: 'rtsps://private.example/model?token=secret',
    category: 'token=secret-cat',
    traits: {
      'sdm.devices.traits.Info': { customName: 'rtsps://private.example/stream?token=secret' },
      'sdm.devices.traits.Fan': { timerMode: 'ON', timerTimeout: 'rtsps://private.example/fan?token=secret' }
    }
  });
  assert.equal(unsafeLabels.model, 'unknown');
  assert.equal(unsafeLabels.category, 'unknown');
  assert.deepEqual(unsafeLabels.traits.info, {});
  assert.deepEqual(unsafeLabels.traits.fan, { timerMode: 'ON' });
  assert.doesNotMatch(JSON.stringify(unsafeLabels), /rtsps:\/\/|token=secret/);

  // Prototype property names and non-string traits are never accepted as mapped traits
  const protoTraits = Object.create(null);
  protoTraits.constructor = { evil: true };
  protoTraits.toString = { evil: true };
  protoTraits['__proto__'] = { evil: true };
  protoTraits.temperature = { ambientTemperatureCelsius: 22 };
  const protoSafe = normalizeNestDevice({
    id: 'dev-proto',
    room: 'family',
    traits: protoTraits,
    supportedTraits: ['constructor', 'toString', '__proto__', 123, null, 'humidity']
  });
  assert.deepEqual(protoSafe.supportedTraits, ['humidity', 'temperature']);
  assert.deepEqual(Object.keys(protoSafe.traits), ['temperature']);

  assert.throws(() => normalizeNestDevice(null), /Invalid device record/);
  assert.throws(() => normalizeNestDevice({ id: 'bad/id', room: 'family' }), /Invalid device record/);
  assert.throws(() => normalizeNestDevice({ id: 'ok-1', room: 'garage' }), /Invalid device record/);
  assert.throws(() => normalizeNestDevice({ id: 'ok-1', room: 'family', provider: 'nest-sdm-v2' }), /Invalid device record/);
  assert.throws(() => normalizeNestDevice({ id: 'ok-1', room: 'family', provider: '' }), /Invalid device record/);
});

test('only explicit, non-contradictory online evidence permits controls and media', async () => {
  const cases = [
    { online: undefined, connectivity: undefined, allowed: false },
    { online: undefined, connectivity: 'UNKNOWN', allowed: false },
    { online: 'true', connectivity: undefined, allowed: false },
    { online: 'true', connectivity: 'ONLINE', allowed: false },
    { online: true, connectivity: 'UNKNOWN', allowed: false },
    { online: true, connectivity: 'OFFLINE', allowed: false },
    { online: false, connectivity: 'ONLINE', allowed: false },
    { online: true, connectivity: undefined, allowed: true },
    { online: undefined, connectivity: 'ONLINE', allowed: true }
  ];
  for (const { online, connectivity, allowed } of cases) {
    const h = createHarness();
    for (const fixture of [thermostatFixture(), cameraFixture()]) {
      fixture.online = online;
      delete fixture.traits['sdm.devices.traits.Connectivity'];
      if (connectivity !== undefined) fixture.traits.connectivity = { status: connectivity };
      h.devices.set(fixture.id, fixture);
      assert.equal(normalizeNestDevice(fixture).online, allowed);
    }
    const status = await h.adapter.getDeviceStatus('sess-owner', { deviceId: 'nest-thermostat-living' });
    assert.equal(status.ok, true);
    assert.equal(status.online, allowed);
    assert.equal(status.stale, !allowed);
    const control = await h.adapter.executeControl('sess-owner', {
      deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', params: { mode: 'COOL' },
      requestId: 'connectivity-control',
      approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'connectivity-control' }
    });
    const media = await h.adapter.requestCameraMedia('sess-owner', {
      deviceId: 'nest-cam-porch', mediaKind: 'snapshot', requestId: 'connectivity-media'
    });
    assert.equal(control.ok, allowed);
    assert.equal(media.ok, allowed);
    if (!allowed) {
      assert.equal(control.code, 'device_offline');
      assert.equal(media.code, 'device_offline');
    }
    assert.equal(h.calls.execute, Number(allowed));
    assert.equal(h.calls.media, Number(allowed));
  }
});

test('control revalidates identity, device policy and approval after waits and retry backoff', async () => {
  for (const stage of ['approval', 'claim', 'backoff']) {
    for (const failure of ['membership', 'identity', 'role', 'ai', 'policy', 'approval', 'auth_error', 'policy_error', 'approval_error']) {
      let revoked = false;
      let attempts = 0;
      let released = 0;
      const request = {
        deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', params: { mode: 'COOL' },
        requestId: `revoke-${stage}-${failure}`, approval: { approved: true }
      };
      const h = createHarness({
        provider: {
          async executeCommand() {
            attempts++;
            if (stage === 'backoff' && attempts === 1) {
              throw Object.assign(Error('Not dispatched'), { executed: false, status: 503 });
            }
            return {};
          }
        },
        options: {
          authenticate: async () => {
            if (revoked && failure === 'auth_error') throw Error('private auth failure');
            if (revoked && failure === 'membership') return null;
            return {
              id: revoked && failure === 'identity' ? 'different-owner' : 'owner-1',
              role: revoked && failure === 'role' ? 'parent' : 'owner',
              isAi: revoked && failure === 'ai'
            };
          },
          authorizeDevice: async () => {
            if (revoked && failure === 'policy_error') throw Error('private policy failure');
            return !(revoked && failure === 'policy');
          },
          verifyApproval: async () => {
            if (revoked && failure === 'approval_error') throw Error('private approval failure');
            const approved = !(revoked && failure === 'approval');
            if (stage === 'approval') revoked = true;
            return approved;
          },
          store: {
            claimControl: async () => {
              if (stage === 'claim') revoked = true;
              return { status: 'claimed' };
            },
            setControl: async () => {},
            releaseControl: async () => { released++; },
            consumeConsent: async () => true,
            acceptEvent: async () => ({ status: 'accepted' })
          },
          sleep: async () => { revoked = true; }
        }
      });
      const result = await h.adapter.executeControl('sess-owner', request);
      const code = ['membership', 'identity', 'role', 'ai', 'auth_error'].includes(failure)
        ? 'unauthenticated'
        : failure.startsWith('policy') ? 'forbidden' : 'approval_required';
      assert.equal(result.code, code, `${stage}/${failure}`);
      assert.equal(attempts, stage === 'backoff' ? 1 : 0, `${stage}/${failure} dispatch`);
      assert.equal(released, 1, `${stage}/${failure} claim released`);
      assert.equal(h.auditLogs.at(-1).code, code);
      assert.doesNotMatch(JSON.stringify(result) + JSON.stringify(h.auditLogs), /private .* failure/);
    }
  }
});

test('revocation during the final approval check denies dispatch and released claims can recover', async () => {
  for (const boundary of ['membership', 'policy', 'release_failure']) {
    let revoked = false;
    let approvalChecks = 0;
    let claimed = false;
    const failRelease = boundary === 'release_failure';
    const h = createHarness({
      options: {
        authenticate: async () => revoked && boundary !== 'policy' ? null : { id: 'owner-1', role: 'owner' },
        authorizeDevice: async () => !(revoked && boundary === 'policy'),
        verifyApproval: async () => {
          if (++approvalChecks === 2) revoked = true;
          return true;
        },
        ...(failRelease ? {
          store: {
            claimControl: async () => {
              if (claimed) return { status: 'in_progress' };
              claimed = true;
              return { status: 'claimed' };
            },
            releaseControl: async () => { throw Error('private storage failure'); },
            setControl: async () => {},
            consumeConsent: async () => true,
            acceptEvent: async () => ({ status: 'accepted' })
          }
        } : {})
      }
    });
    const request = {
      deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', params: { mode: 'COOL' },
      requestId: `final-approval-${boundary}`, approval: { approved: true }
    };
    const denied = await h.adapter.executeControl('sess-owner', request);
    assert.equal(denied.code, boundary === 'policy' ? 'forbidden' : 'unauthenticated');
    assert.equal(h.calls.execute, 0);
    assert.equal(h.auditLogs.at(-1).code, denied.code);
    assert.doesNotMatch(JSON.stringify(denied), /private storage/);
    revoked = false;
    if (failRelease) {
      const blocked = await h.adapter.executeControl('sess-owner', request);
      assert.equal(blocked.code, 'in_progress');
      assert.equal(h.calls.execute, 0);
    } else {
      const recovered = await h.adapter.executeControl('sess-owner', request);
      assert.equal(recovered.ok, true);
      assert.equal(recovered.replayed, false);
      assert.equal(h.calls.execute, 1);
    }
  }
});

test('authentication, room isolation, and default-deny authorization protect reads and controls', async () => {
  const h = createHarness();
  assert.equal(h.adapter.isEnabled(), true);
  assert.deepEqual(h.adapter.capabilities().providers, [PROVIDERS.NEST_SDM]);

  // Unauthenticated caller cannot reach provider
  const unauth = await h.adapter.listDevices('invalid-session');
  assert.equal(unauth.ok, false);
  assert.equal(unauth.code, 'unauthenticated');
  assert.equal(h.calls.list, 0);

  // Owner sees Nest devices (Alexa hidden while bridge disabled)
  const ownerList = await h.adapter.listDevices('sess-owner');
  assert.equal(ownerList.ok, true);
  assert.deepEqual(
    ownerList.devices.map(d => d.id).sort(),
    ['nest-cam-parents', 'nest-cam-porch', 'nest-thermostat-2020', 'nest-thermostat-living']
  );

  // Parent cannot see private camera
  const parentList = await h.adapter.listDevices('sess-parent');
  assert.equal(parentList.devices.some(d => d.id === 'nest-cam-parents'), false);

  // Child sees only family thermostat and is denied parents/private even if authorizeDevice is permissive
  const permissiveChild = createHarness({
    options: {
      authorizeDevice: async () => true
    }
  });
  const childBlockedParents = await permissiveChild.adapter.getDeviceStatus('sess-child', {
    deviceId: 'nest-thermostat-2020'
  });
  assert.equal(childBlockedParents.ok, false);
  assert.equal(childBlockedParents.code, 'forbidden');

  const childBlockedPrivate = await permissiveChild.adapter.getDeviceStatus('sess-child', {
    deviceId: 'nest-cam-parents'
  });
  assert.equal(childBlockedPrivate.ok, false);
  assert.equal(childBlockedPrivate.code, 'forbidden');

  // Throwing authenticate / authorizeDevice fail closed
  const faultyAuth = createHarness({
    options: {
      authenticate: async () => {
        throw Error('auth down');
      }
    }
  });
  assert.equal((await faultyAuth.adapter.getDeviceStatus('sess-owner', { deviceId: 'nest-thermostat-living' })).code, 'unauthenticated');

  const faultyAuthz = createHarness({
    options: {
      authorizeDevice: async () => {
        throw Error('policy down');
      }
    }
  });
  assert.equal((await faultyAuthz.adapter.getDeviceStatus('sess-owner', { deviceId: 'nest-thermostat-living' })).code, 'forbidden');

  // Child denied control on family thermostat by policy
  const childControl = await h.adapter.executeControl('sess-child', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_mode',
    params: { mode: 'COOL' },
    requestId: 'req-child-1',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-child-1' }
  });
  assert.equal(childControl.ok, false);
  assert.equal(childControl.code, 'forbidden');
  assert.equal(h.calls.execute, 0);

  // Trait selection is snapshotted before async authorization and filters nested device.traits (online & offline)
  const mutableTraits = ['temperature'];
  let releaseTraitAuthz;
  const traitAuthzPending = new Promise(resolve => {
    releaseTraitAuthz = resolve;
  });
  let markTraitAuthzEntered;
  const traitAuthzEntered = new Promise(resolve => {
    markTraitAuthzEntered = resolve;
  });
  const hTraitScoped = createHarness({
    options: {
      authorizeDevice: async ({ traits }) => {
        markTraitAuthzEntered();
        await traitAuthzPending;
        return Array.isArray(traits) && traits.length === 1 && traits[0] === 'temperature';
      }
    }
  });
  const scopedStatusPromise = hTraitScoped.adapter.getDeviceStatus('sess-owner', {
    deviceId: 'nest-thermostat-living',
    traits: mutableTraits
  });
  await traitAuthzEntered;
  // Mutating caller array mid-authorization must not expose unapproved 'info' trait
  mutableTraits[0] = 'info';
  releaseTraitAuthz();
  const scopedOnline = await scopedStatusPromise;
  assert.equal(scopedOnline.ok, true);
  assert.deepEqual(Object.keys(scopedOnline.traits), ['temperature']);
  assert.deepEqual(Object.keys(scopedOnline.device.traits), ['temperature']);
  assert.equal('info' in scopedOnline.device.traits, false);

  // Offline status response also filters nested device.traits to the authorized selection
  const hTraitOffline = createHarness({
    options: {
      authorizeDevice: async ({ traits }) => Array.isArray(traits) && traits.length === 1 && traits[0] === 'temperature'
    }
  });
  hTraitOffline.devices.set(
    'nest-thermostat-living',
    thermostatFixture({ online: false })
  );
  const scopedOffline = await hTraitOffline.adapter.getDeviceStatus('sess-owner', {
    deviceId: 'nest-thermostat-living',
    traits: ['temperature']
  });
  assert.equal(scopedOffline.ok, true);
  assert.equal(scopedOffline.status, 'offline');
  assert.deepEqual(Object.keys(scopedOffline.traits), ['temperature']);
  assert.deepEqual(Object.keys(scopedOffline.device.traits), ['temperature']);
  assert.equal('info' in scopedOffline.device.traits, false);
});

test('unsupported traits, unsupported commands, invalid params, and Alexa bridge gating fail closed', async () => {
  const h = createHarness();

  // Invalid request shapes
  assert.equal((await h.adapter.getDeviceStatus('sess-owner', { deviceId: 'bad id' })).code, 'invalid_request');
  assert.equal((await h.adapter.getDeviceStatus('sess-owner', { deviceId: 'nest-thermostat-living', traits: [] })).code, 'invalid_request');
  assert.equal((await h.adapter.executeControl('sess-owner', { deviceId: 'bad id', command: 'thermostat.set_mode', requestId: 'r1' })).code, 'invalid_request');

  // Model-specific unsupported trait (Nest Thermostat 2020 fixture has no fan trait)
  const noFanRead = await h.adapter.getDeviceStatus('sess-owner', {
    deviceId: 'nest-thermostat-2020',
    traits: ['temperature', 'fan']
  });
  assert.equal(noFanRead.ok, false);
  assert.equal(noFanRead.code, 'unsupported_trait');
  assert.deepEqual(noFanRead.unsupportedTraits, ['fan']);

  // Unknown / unsupported Nest trait (e.g., Nest Protect / lock)
  const unknownTrait = await h.adapter.getDeviceStatus('sess-owner', {
    deviceId: 'nest-thermostat-living',
    traits: ['nest_protect_smoke']
  });
  assert.equal(unknownTrait.ok, false);
  assert.equal(unknownTrait.code, 'unsupported_trait');

  // Model-specific unsupported control trait
  const noFanCtrl = await h.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-2020',
    command: 'fan.set_timer',
    params: { timerMode: 'ON', durationSeconds: 900 },
    requestId: 'req-nofan',
    approval: { approved: true, deviceId: 'nest-thermostat-2020', command: 'fan.set_timer', requestId: 'req-nofan' }
  });
  assert.equal(noFanCtrl.ok, false);
  assert.equal(noFanCtrl.code, 'unsupported_trait');
  assert.equal(h.calls.execute, 0);

  // Model-specific unsupported thermostat mode (Nest Thermostat 2020 only advertises HEAT and OFF)
  const unsupportedMode = await h.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-2020',
    command: 'thermostat.set_mode',
    params: { mode: 'COOL' },
    requestId: 'req-no-cool',
    approval: { approved: true, deviceId: 'nest-thermostat-2020', command: 'thermostat.set_mode', requestId: 'req-no-cool' }
  });
  assert.equal(unsupportedMode.ok, false);
  assert.equal(unsupportedMode.code, 'unsupported_trait');
  assert.equal(h.calls.execute, 0);

  // Supported thermostat mode on the same 2020 device succeeds
  const supportedMode2020 = await h.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-2020',
    command: 'thermostat.set_mode',
    params: { mode: 'HEAT' },
    requestId: 'req-2020-heat',
    approval: { approved: true, deviceId: 'nest-thermostat-2020', command: 'thermostat.set_mode', requestId: 'req-2020-heat' }
  });
  assert.equal(supportedMode2020.ok, true);
  assert.equal(h.calls.execute, 1);

  // Provider returning a different device ID than requested is rejected across status, control, and media
  let authzCalled = 0;
  let approvalCalled = 0;
  const hMismatch = createHarness({
    provider: {
      async getDevice() {
        return thermostatFixture({ id: 'nest-thermostat-living' });
      }
    },
    options: {
      authorizeDevice: async () => {
        authzCalled++;
        return true;
      },
      verifyApproval: async () => {
        approvalCalled++;
        return true;
      }
    }
  });
  assert.equal((await hMismatch.adapter.getDeviceStatus('sess-owner', { deviceId: 'nest-other-id' })).code, 'provider_unavailable');
  assert.equal(
    (await hMismatch.adapter.executeControl('sess-owner', {
      deviceId: 'nest-other-id',
      command: 'thermostat.set_mode',
      params: { mode: 'HEAT' },
      requestId: 'req-id-mismatch',
      approval: { approved: true }
    })).code,
    'provider_unavailable'
  );
  assert.equal(
    (await hMismatch.adapter.requestCameraMedia('sess-owner', {
      deviceId: 'nest-other-id',
      mediaKind: 'snapshot',
      requestId: 'req-media-mismatch'
    })).code,
    'provider_unavailable'
  );
  assert.equal(authzCalled, 0);
  assert.equal(approvalCalled, 0);
  assert.equal(hMismatch.calls.execute, 0);
  assert.equal(hMismatch.calls.media, 0);

  // Unsupported command
  assert.equal(
    (await h.adapter.executeControl('sess-owner', { deviceId: 'nest-thermostat-living', command: 'lock.unlock', params: {}, requestId: 'req-lock' })).code,
    'unsupported_command'
  );

  // Invalid params (out of bounds, deadband < 1C, extra keys, bad fan duration)
  for (const [command, params] of [
    ['thermostat.set_mode', { mode: 'TURBO' }],
    ['thermostat.set_mode', { mode: 'HEAT', extra: 1 }],
    ['thermostat.set_heat', { heatCelsius: 40 }],
    ['thermostat.set_cool', { coolCelsius: 10 }],
    ['thermostat.set_range', { heatCelsius: 22, coolCelsius: 22.5 }],
    ['thermostat.set_eco', { mode: 'SUPER_ECO' }],
    ['fan.set_timer', { timerMode: 'OFF', durationSeconds: 60 }],
    ['fan.set_timer', { timerMode: 'ON', durationSeconds: 10 }],
    ['fan.set_timer', { timerMode: 'INVALID' }]
  ]) {
    const res = await h.adapter.executeControl('sess-owner', {
      deviceId: 'nest-thermostat-living',
      command,
      params,
      requestId: 'req-bad-param'
    });
    assert.equal(res.code, 'invalid_params', `expected invalid_params for ${command}`);
  }

  // Alexa bridge disabled by default (both read and control)
  assert.equal((await h.adapter.getDeviceStatus('sess-owner', { deviceId: 'ha-alexa-kitchen' })).code, 'bridge_disabled');
  assert.equal(
    (await h.adapter.executeControl('sess-owner', {
      deviceId: 'ha-alexa-kitchen',
      command: 'alexa.trigger_routine',
      params: { routineId: 'bedtime-lights' },
      requestId: 'req-alexa-off'
    })).code,
    'bridge_disabled'
  );

  // When Alexa bridge is explicitly enabled, validated + approved commands succeed and bad params fail
  const alexa = createHarness({ options: { alexaBridgeEnabled: true } });
  assert.deepEqual(alexa.adapter.capabilities().providers, [PROVIDERS.NEST_SDM, PROVIDERS.HOME_ASSISTANT_ALEXA]);
  assert.equal(
    (await alexa.adapter.executeControl('sess-owner', {
      deviceId: 'ha-alexa-kitchen',
      command: 'alexa.announce',
      params: { message: 'line1\nline2' },
      requestId: 'req-alexa-nl'
    })).code,
    'invalid_params'
  );
  assert.equal(
    (await alexa.adapter.executeControl('sess-owner', {
      deviceId: 'ha-alexa-kitchen',
      command: 'alexa.trigger_routine',
      params: { routineId: 'bad id' },
      requestId: 'req-alexa-badid'
    })).code,
    'invalid_params'
  );
  // Provider mismatch rejected
  assert.equal(
    (await alexa.adapter.executeControl('sess-owner', {
      deviceId: 'nest-thermostat-living',
      command: 'alexa.trigger_routine',
      params: { routineId: 'routine-1' },
      requestId: 'req-mismatch'
    })).code,
    'unsupported_trait'
  );
  const alexaOk = await alexa.adapter.executeControl('sess-owner', {
    deviceId: 'ha-alexa-kitchen',
    command: 'alexa.announce',
    params: { message: 'Dinner is ready' },
    requestId: 'req-alexa-1',
    approval: { approved: true, deviceId: 'ha-alexa-kitchen', command: 'alexa.announce', requestId: 'req-alexa-1' }
  });
  assert.equal(alexaOk.ok, true);
  assert.equal(alexaOk.provider, PROVIDERS.HOME_ASSISTANT_ALEXA);
  // Audit must NOT contain announcement text
  assert.doesNotMatch(JSON.stringify(alexa.auditLogs), /Dinner is ready/);
});

test('explicit approval is required for every control and valid bounded controls succeed', async () => {
  const h = createHarness();

  // Missing approval
  const missing = await h.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_heat',
    params: { heatCelsius: 21.5 },
    requestId: 'req-no-approval'
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'approval_required');
  assert.equal(h.calls.execute, 0);

  // Mismatched approval
  const wrongApproval = await h.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_heat',
    params: { heatCelsius: 21.5 },
    requestId: 'req-wrong-approval',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_cool', requestId: 'req-wrong-approval' }
  });
  assert.equal(wrongApproval.code, 'approval_required');

  // Throwing verifyApproval fails closed
  const throwingApproval = createHarness({
    options: {
      verifyApproval: async () => {
        throw Error('approval verifier unavailable');
      }
    }
  });
  assert.equal(
    (await throwingApproval.adapter.executeControl('sess-owner', {
      deviceId: 'nest-thermostat-living',
      command: 'thermostat.set_mode',
      params: { mode: 'HEAT' },
      requestId: 'req-throw-app',
      approval: { approved: true }
    })).code,
    'approval_required'
  );

  // Setpoint commands require compatible thermostat mode and non-MANUAL_ECO state
  const badSetpoints = [
    ['thermostat.set_cool', { coolCelsius: 24.5 }, 'HEAT', 'OFF'],
    ['thermostat.set_range', { heatCelsius: 19, coolCelsius: 24 }, 'HEAT', 'OFF'],
    ['thermostat.set_heat', { heatCelsius: 21 }, 'COOL', 'OFF'],
    ['thermostat.set_heat', { heatCelsius: 21 }, 'HEAT', 'MANUAL_ECO'],
    ['thermostat.set_cool', { coolCelsius: 24.5 }, 'COOL', 'MANUAL_ECO'],
    ['thermostat.set_range', { heatCelsius: 19, coolCelsius: 24 }, 'HEATCOOL', 'MANUAL_ECO']
  ];
  for (const [command, params, mode, eco] of badSetpoints) {
    h.devices.set(
      'nest-thermostat-living',
      thermostatFixture({
        traits: {
          ...thermostatFixture().traits,
          'sdm.devices.traits.ThermostatMode': { mode, availableModes: ['HEAT', 'COOL', 'HEATCOOL', 'OFF'] },
          'sdm.devices.traits.ThermostatEco': { mode: eco, heatCelsius: 15, coolCelsius: 26 }
        }
      })
    );
    const denied = await h.adapter.executeControl('sess-owner', {
      deviceId: 'nest-thermostat-living',
      command,
      params,
      requestId: `req-bad-sp-${command}-${mode}-${eco}`,
      approval: { approved: true, deviceId: 'nest-thermostat-living', command, requestId: `req-bad-sp-${command}-${mode}-${eco}` }
    });
    assert.equal(denied.ok, false, `expected ${command} in ${mode}/${eco} to fail`);
    assert.equal(denied.code, 'unsupported_trait');
  }
  assert.equal(h.calls.execute, 0);

  // All valid Nest control commands succeed with exact approval and compatible device mode
  const cases = [
    ['thermostat.set_mode', { mode: 'HEATCOOL' }, 'req-ok-1', 'HEAT'],
    ['thermostat.set_heat', { heatCelsius: 20.54 }, 'req-ok-2', 'HEAT'],
    ['thermostat.set_cool', { coolCelsius: 24.5 }, 'req-ok-3', 'COOL'],
    ['thermostat.set_range', { heatCelsius: 19, coolCelsius: 24 }, 'req-ok-4', 'HEATCOOL'],
    ['thermostat.set_eco', { mode: 'MANUAL_ECO' }, 'req-ok-5', 'HEAT'],
    ['fan.set_timer', { timerMode: 'ON', durationSeconds: 900 }, 'req-ok-6', 'HEAT'],
    ['fan.set_timer', { timerMode: 'OFF' }, 'req-ok-7', 'HEAT']
  ];
  for (const [command, params, requestId, mode] of cases) {
    h.devices.set(
      'nest-thermostat-living',
      thermostatFixture({
        traits: {
          ...thermostatFixture().traits,
          'sdm.devices.traits.ThermostatMode': { mode, availableModes: ['HEAT', 'COOL', 'HEATCOOL', 'OFF'] }
        }
      })
    );
    const res = await h.adapter.executeControl('sess-owner', {
      deviceId: 'nest-thermostat-living',
      command,
      params,
      requestId,
      approval: { approved: true, deviceId: 'nest-thermostat-living', command, requestId }
    });
    assert.equal(res.ok, true, `expected ${command} to succeed`);
    assert.equal(res.status, 'executed');
    assert.equal(res.replayed, false);
    assert.equal('internalSecret' in res, false);
  }
  assert.equal(h.calls.execute, cases.length);

  // Replaying an executed setpoint request after mode changes to OFF, MANUAL_ECO, or offline returns saved receipt
  const replayHeatReq = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_heat',
    params: { heatCelsius: 20.54 },
    requestId: 'req-ok-2',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_heat', requestId: 'req-ok-2' }
  };
  for (const mutated of [
    thermostatFixture({
      traits: {
        ...thermostatFixture().traits,
        'sdm.devices.traits.ThermostatMode': { mode: 'OFF', availableModes: ['HEAT', 'COOL', 'HEATCOOL', 'OFF'] }
      }
    }),
    thermostatFixture({
      traits: {
        ...thermostatFixture().traits,
        'sdm.devices.traits.ThermostatEco': { mode: 'MANUAL_ECO', heatCelsius: 15, coolCelsius: 26 }
      }
    }),
    thermostatFixture({ online: false })
  ]) {
    h.devices.set('nest-thermostat-living', mutated);
    const replayed = await h.adapter.executeControl('sess-owner', replayHeatReq);
    assert.equal(replayed.ok, true);
    assert.equal(replayed.status, 'executed');
    assert.equal(replayed.replayed, true);
  }
  assert.equal(h.calls.execute, cases.length);

  // Rejected new setpoint in OFF releases its claim so retrying once back in HEAT succeeds
  const recoverReq = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_heat',
    params: { heatCelsius: 21 },
    requestId: 'req-sp-release-recover',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_heat', requestId: 'req-sp-release-recover' }
  };
  h.devices.set(
    'nest-thermostat-living',
    thermostatFixture({
      traits: {
        ...thermostatFixture().traits,
        'sdm.devices.traits.ThermostatMode': { mode: 'OFF', availableModes: ['HEAT', 'COOL', 'HEATCOOL', 'OFF'] }
      }
    })
  );
  assert.equal((await h.adapter.executeControl('sess-owner', recoverReq)).code, 'unsupported_trait');
  h.devices.set('nest-thermostat-living', thermostatFixture());
  const recoveredSp = await h.adapter.executeControl('sess-owner', recoverReq);
  assert.equal(recoveredSp.ok, true);
  assert.equal(recoveredSp.replayed, false);

  // Replaying an uncertain setpoint outcome after mode/Eco change still returns uncertain_outcome
  const hUncertainSp = createHarness({
    options: { timeoutMs: 50, maxRetries: 0 },
    provider: {
      async executeCommand() {
        hUncertainSp.calls.execute++;
        return new Promise(() => {});
      }
    }
  });
  const uncSpReq = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_heat',
    params: { heatCelsius: 21 },
    requestId: 'req-unc-sp-1',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_heat', requestId: 'req-unc-sp-1' }
  };
  const uncFirst = await hUncertainSp.adapter.executeControl('sess-owner', uncSpReq);
  assert.equal(uncFirst.code, 'uncertain_outcome');
  hUncertainSp.devices.set(
    'nest-thermostat-living',
    thermostatFixture({
      traits: {
        ...thermostatFixture().traits,
        'sdm.devices.traits.ThermostatMode': { mode: 'OFF', availableModes: ['HEAT', 'COOL', 'HEATCOOL', 'OFF'] },
        'sdm.devices.traits.ThermostatEco': { mode: 'MANUAL_ECO', heatCelsius: 15, coolCelsius: 26 }
      }
    })
  );
  const uncReplay = await hUncertainSp.adapter.executeControl('sess-owner', uncSpReq);
  assert.equal(uncReplay.ok, false);
  assert.equal(uncReplay.code, 'uncertain_outcome');
  assert.equal(uncReplay.replayed, true);
  assert.equal(hUncertainSp.calls.execute, 1);
});

test('idempotency, concurrent deduplication, and conflicting requestId detection work safely', async () => {
  let releaseProvider;
  const started = new Promise(resolve => {
    releaseProvider = resolve;
  });
  let finishExec;
  const execGate = new Promise(resolve => {
    finishExec = resolve;
  });

  const h = createHarness({
    provider: {
      async executeCommand() {
        h.calls.execute++;
        releaseProvider();
        await execGate;
        return { ok: true };
      }
    }
  });

  const req = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_heat',
    params: { heatCelsius: 21 },
    requestId: 'req-idem-1',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_heat', requestId: 'req-idem-1' }
  };

  // Launch first call and wait until it is in-flight at the provider
  const firstPromise = h.adapter.executeControl('sess-owner', req);
  await started;

  // Concurrent identical call coalesces onto in-flight execution
  const concurrentSame = h.adapter.executeControl('sess-owner', req);

  // Concurrent conflicting params with same requestId fails immediately
  const concurrentConflict = await h.adapter.executeControl('sess-owner', {
    ...req,
    params: { heatCelsius: 23 }
  });
  assert.equal(concurrentConflict.ok, false);
  assert.equal(concurrentConflict.code, 'idempotency_conflict');

  finishExec();
  const [first, second] = await Promise.all([firstPromise, concurrentSame]);
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  assert.equal(second.ok, true);
  assert.equal(second.replayed, true);
  assert.equal(h.calls.execute, 1);

  // Post-completion replay returns stored receipt without calling provider again
  const third = await h.adapter.executeControl('sess-owner', req);
  assert.equal(third.ok, true);
  assert.equal(third.replayed, true);
  assert.equal(h.calls.execute, 1);

  // Post-completion conflict fails closed
  const postConflict = await h.adapter.executeControl('sess-owner', {
    ...req,
    params: { heatCelsius: 22 }
  });
  assert.equal(postConflict.ok, false);
  assert.equal(postConflict.code, 'idempotency_conflict');
});

test('atomic control claims prevent cross-adapter and delayed-lookup double dispatch', async () => {
  // Shared durable store between two adapter instances
  const sharedControls = new Map();
  const sharedStore = {
    async claimControl(id, fingerprint) {
      const existing = sharedControls.get(id);
      if (existing) {
        if (existing.fingerprint !== fingerprint) return { status: 'conflict' };
        if (existing.status === 'completed') {
          return { status: 'completed', fingerprint: existing.fingerprint, result: existing.result };
        }
        return { status: 'in_progress', fingerprint: existing.fingerprint };
      }
      sharedControls.set(id, { status: 'in_progress', fingerprint });
      return { status: 'claimed' };
    },
    async setControl(id, entry) {
      sharedControls.set(id, { status: 'completed', fingerprint: entry.fingerprint, result: entry.result });
    },
    async releaseControl(id, fingerprint) {
      const existing = sharedControls.get(id);
      if (existing && existing.status === 'in_progress' && existing.fingerprint === fingerprint) {
        sharedControls.delete(id);
      }
    },
    consumeConsent: async () => true,
    acceptEvent: async () => ({ status: 'accepted' })
  };

  let sharedExecCount = 0;
  let markStarted;
  const execStarted = new Promise(resolve => {
    markStarted = resolve;
  });
  let finishExec;
  const execGate = new Promise(resolve => {
    finishExec = resolve;
  });
  const sharedProvider = {
    async executeCommand() {
      sharedExecCount++;
      markStarted();
      await execGate;
      return { ok: true };
    }
  };

  const hA = createHarness({ provider: sharedProvider, options: { store: sharedStore } });
  const hB = createHarness({ provider: sharedProvider, options: { store: sharedStore } });

  const req = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_heat',
    params: { heatCelsius: 21 },
    requestId: 'req-cross-1',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_heat', requestId: 'req-cross-1' }
  };

  const firstPromise = hA.adapter.executeControl('sess-owner', req);
  await execStarted;

  // Second adapter sharing the store sees in_progress and does NOT dispatch again
  const crossInFlight = await hB.adapter.executeControl('sess-owner', req);
  assert.equal(crossInFlight.ok, false);
  assert.equal(crossInFlight.code, 'in_progress');
  assert.equal(crossInFlight.retryable, true);
  assert.equal(sharedExecCount, 1);

  // Conflicting params on second adapter fail closed with idempotency_conflict
  const crossConflict = await hB.adapter.executeControl('sess-owner', {
    ...req,
    params: { heatCelsius: 23 }
  });
  assert.equal(crossConflict.ok, false);
  assert.equal(crossConflict.code, 'idempotency_conflict');
  assert.equal(sharedExecCount, 1);

  finishExec();
  const firstRes = await firstPromise;
  assert.equal(firstRes.ok, true);
  assert.equal(firstRes.replayed, false);

  // After completion, second adapter replays the stored receipt without dispatching
  const crossReplay = await hB.adapter.executeControl('sess-owner', req);
  assert.equal(crossReplay.ok, true);
  assert.equal(crossReplay.replayed, true);
  assert.equal(sharedExecCount, 1);

  // Same-tick concurrent calls on the default bounded store coalesce via atomic claimControl
  const hSameTick = createHarness();
  const sameTickReq = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_mode',
    params: { mode: 'COOL' },
    requestId: 'req-same-tick-1',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-same-tick-1' }
  };
  const [tickA, tickB] = await Promise.all([
    hSameTick.adapter.executeControl('sess-owner', sameTickReq),
    hSameTick.adapter.executeControl('sess-owner', sameTickReq)
  ]);
  assert.equal(tickA.ok, true);
  assert.equal(tickB.ok, true);
  assert.equal([tickA, tickB].filter(r => r.replayed === false).length, 1);
  assert.equal([tickA, tickB].filter(r => r.replayed === true).length, 1);
  assert.equal(hSameTick.calls.execute, 1);

  // Delayed claimControl within a single adapter resuming after first call finishes cannot redispatch
  let claimCall = 0;
  let releaseDelayedClaim;
  const delayedClaimGate = new Promise(resolve => {
    releaseDelayedClaim = resolve;
  });
  let markDelayedClaimEntered;
  const delayedClaimEntered = new Promise(resolve => {
    markDelayedClaimEntered = resolve;
  });
  let delayedExecCalls = 0;
  const hDelayed = createHarness({
    provider: {
      async executeCommand() {
        delayedExecCalls++;
        return { ok: true };
      }
    },
    options: {
      store: {
        async claimControl() {
          claimCall++;
          if (claimCall === 1) {
            markDelayedClaimEntered();
            await delayedClaimGate;
            // Even if a broken store returned claimed late, local receipt stops redispatch
            return { status: 'claimed' };
          }
          return { status: 'claimed' };
        },
        async setControl() {
          throw Error('write failed');
        },
        async releaseControl() {},
        consumeConsent: async () => true,
        acceptEvent: async () => ({ status: 'accepted' })
      }
    }
  });
  const delayedReq = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_mode',
    params: { mode: 'HEAT' },
    requestId: 'req-delayed-race',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-delayed-race' }
  };
  const slowCall = hDelayed.adapter.executeControl('sess-owner', delayedReq);
  await delayedClaimEntered;
  const fastCall = await hDelayed.adapter.executeControl('sess-owner', delayedReq);
  assert.equal(fastCall.ok, true);
  assert.equal(fastCall.replayed, false);
  assert.equal(delayedExecCalls, 1);
  releaseDelayedClaim();
  const slowRes = await slowCall;
  assert.equal(slowRes.ok, true);
  assert.equal(slowRes.replayed, true);
  assert.equal(delayedExecCalls, 1);

  // Malformed claimControl responses fail closed with storage_unavailable
  for (const badClaim of [null, { status: 'unknown_status' }]) {
    const hBadClaim = createHarness({
      options: {
        store: {
          claimControl: async () => badClaim,
          setControl: async () => {},
          releaseControl: async () => {},
          consumeConsent: async () => true,
          acceptEvent: async () => ({ status: 'accepted' })
        }
      }
    });
    const res = await hBadClaim.adapter.executeControl('sess-owner', {
      deviceId: 'nest-thermostat-living',
      command: 'thermostat.set_mode',
      params: { mode: 'OFF' },
      requestId: 'req-bad-claim',
      approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-bad-claim' }
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'storage_unavailable');
    assert.equal(hBadClaim.calls.execute, 0);
  }

  // Pre-dispatch rejection releases claim so same requestId can succeed later; failing releaseControl fails safe
  let shouldReject = true;
  const hRelease = createHarness({
    provider: {
      async executeCommand() {
        hRelease.calls.execute++;
        if (shouldReject) {
          throw Object.assign(Error('offline before dispatch'), { code: 'device_offline', executed: false });
        }
        return { ok: true };
      }
    }
  });
  const releaseReq = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_mode',
    params: { mode: 'HEAT' },
    requestId: 'req-release-1',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-release-1' }
  };
  const firstOff = await hRelease.adapter.executeControl('sess-owner', releaseReq);
  assert.equal(firstOff.code, 'device_offline');
  shouldReject = false;
  const retryAfterRelease = await hRelease.adapter.executeControl('sess-owner', releaseReq);
  assert.equal(retryAfterRelease.ok, true);
  assert.equal(retryAfterRelease.replayed, false);
  assert.equal(hRelease.calls.execute, 2);

  // Delayed claimControl acquiring a new reservation while an earlier pre-dispatch failure is still auditing
  // must release its new reservation after coalescing so subsequent retries do not stall in in_progress.
  const asyncClaimStore = new Map();
  let releaseFirstAudit;
  const firstAuditGate = new Promise(resolve => {
    releaseFirstAudit = resolve;
  });
  let markFirstAuditEntered;
  const firstAuditEntered = new Promise(resolve => {
    markFirstAuditEntered = resolve;
  });
  let releaseSecondClaim;
  const secondClaimGate = new Promise(resolve => {
    releaseSecondClaim = resolve;
  });
  let markSecondClaimEntered;
  const secondClaimEntered = new Promise(resolve => {
    markSecondClaimEntered = resolve;
  });
  let claimCallNum = 0;
  let strandExecCalls = 0;
  let strandFailPreDispatch = true;
  const hStrand = createHarness({
    provider: {
      async executeCommand() {
        strandExecCalls++;
        if (strandFailPreDispatch) {
          throw Object.assign(Error('pre-dispatch reject'), { executed: false, retryable: false });
        }
        return { ok: true };
      }
    },
    options: {
      audit: async rec => {
        if (rec.operation === 'execute_control' && rec.code === 'provider_rejected' && !rec.replayed) {
          markFirstAuditEntered();
          await firstAuditGate;
        }
      },
      store: {
        async claimControl(id, fp) {
          claimCallNum++;
          if (claimCallNum === 2) {
            markSecondClaimEntered();
            await secondClaimGate;
          }
          const existing = asyncClaimStore.get(id);
          if (existing) {
            if (existing.fingerprint !== fp) return { status: 'conflict' };
            if (existing.status === 'completed') return { status: 'completed', result: existing.result };
            return { status: 'in_progress' };
          }
          asyncClaimStore.set(id, { status: 'in_progress', fingerprint: fp });
          return { status: 'claimed' };
        },
        async setControl(id, entry) {
          asyncClaimStore.set(id, { status: 'completed', fingerprint: entry.fingerprint, result: entry.result });
        },
        async releaseControl(id, fp) {
          const existing = asyncClaimStore.get(id);
          if (existing?.status === 'in_progress' && existing.fingerprint === fp) {
            asyncClaimStore.delete(id);
          }
        },
        consumeConsent: async () => true,
        acceptEvent: async () => ({ status: 'accepted' })
      }
    }
  });
  const strandReq = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_mode',
    params: { mode: 'HEAT' },
    requestId: 'req-strand-race',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-strand-race' }
  };
  const strandCall1 = hStrand.adapter.executeControl('sess-owner', strandReq);
  const strandCall2 = hStrand.adapter.executeControl('sess-owner', strandReq);
  await Promise.all([firstAuditEntered, secondClaimEntered]);
  // Call 1 has released its claim and is paused in audit (still in inFlightControls).
  // Now let Call 2 acquire a fresh claim from asyncClaimStore and coalesce onto Call 1!
  releaseSecondClaim();
  await Promise.resolve();
  releaseFirstAudit();
  const [strandRes1, strandRes2] = await Promise.all([strandCall1, strandCall2]);
  assert.equal(strandRes1.code, 'provider_rejected');
  assert.equal(strandRes2.code, 'provider_rejected');
  assert.equal(strandRes2.replayed, true);
  assert.equal(asyncClaimStore.has('req-strand-race'), false);
  // Subsequent retry must succeed rather than getting stuck in in_progress!
  strandFailPreDispatch = false;
  const strandCall3 = await hStrand.adapter.executeControl('sess-owner', strandReq);
  assert.equal(strandCall3.ok, true);
  assert.equal(strandExecCalls, 2);

  // Failing releaseControl on pre-dispatch cancel/reject still returns safe error
  const releaseAbort = new AbortController();
  const hReleaseFail = createHarness({
    provider: {
      async executeCommand() {
        throw Object.assign(Error('rejected'), { executed: false });
      }
    },
    options: {
      store: {
        claimControl: async () => ({ status: 'claimed' }),
        setControl: async () => {},
        releaseControl: async () => {
          throw Error('release failed');
        },
        consumeConsent: async () => true,
        acceptEvent: async () => ({ status: 'accepted' })
      }
    }
  });
  assert.equal(
    (await hReleaseFail.adapter.executeControl('sess-owner', releaseReq)).code,
    'provider_rejected'
  );
  releaseAbort.abort();
  const hReleaseCancelFail = createHarness({
    options: {
      verifyApproval: async () => true,
      store: {
        claimControl: async () => ({ status: 'claimed' }),
        setControl: async () => {},
        releaseControl: async () => {
          throw Error('release failed');
        },
        consumeConsent: async () => true,
        acceptEvent: async () => ({ status: 'accepted' })
      }
    }
  });
  assert.equal(
    (await hReleaseCancelFail.adapter.executeControl('sess-owner', { ...releaseReq, signal: releaseAbort.signal })).code,
    'cancelled'
  );
});

test('control receipt persistence failures retain local tombstones and bounded control store fails closed at capacity', async () => {
  // Store whose claimControl always grants a claim and setControl always rejects
  let setFailCalls = 0;
  const writeFailingStore = () => ({
    claimControl: async () => ({ status: 'claimed' }),
    setControl: async () => {
      setFailCalls++;
      throw Error('receipt write failed');
    },
    releaseControl: async () => {},
    consumeConsent: async () => true,
    acceptEvent: async () => ({ status: 'accepted' })
  });

  // Executed control whose setControl fails retains a local receipt so retries cannot repeat the mutation
  const hExecFail = createHarness({ options: { store: writeFailingStore() } });
  const execReq = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_mode',
    params: { mode: 'COOL' },
    requestId: 'req-local-exec',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-local-exec' }
  };
  const execFirst = await hExecFail.adapter.executeControl('sess-owner', execReq);
  assert.equal(execFirst.ok, true);
  assert.equal(execFirst.replayed, false);
  assert.equal(hExecFail.calls.execute, 1);

  const execReplay = await hExecFail.adapter.executeControl('sess-owner', execReq);
  assert.equal(execReplay.ok, true);
  assert.equal(execReplay.replayed, true);
  assert.equal(hExecFail.calls.execute, 1);

  const execConflict = await hExecFail.adapter.executeControl('sess-owner', {
    ...execReq,
    params: { mode: 'HEAT' }
  });
  assert.equal(execConflict.ok, false);
  assert.equal(execConflict.code, 'idempotency_conflict');
  assert.equal(hExecFail.calls.execute, 1);

  // Uncertain outcome whose setControl fails retains a local tombstone so retries cannot redispatch
  let uncertainExecs = 0;
  const hUncertainFail = createHarness({
    provider: {
      async executeCommand() {
        uncertainExecs++;
        throw Error('network dropped after send');
      }
    },
    options: { store: writeFailingStore() }
  });
  const uncertainReq = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_heat',
    params: { heatCelsius: 21 },
    requestId: 'req-local-uncertain',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_heat', requestId: 'req-local-uncertain' }
  };
  const uncFirst = await hUncertainFail.adapter.executeControl('sess-owner', uncertainReq);
  assert.equal(uncFirst.ok, false);
  assert.equal(uncFirst.code, 'uncertain_outcome');
  assert.equal(uncertainExecs, 1);

  const uncReplay = await hUncertainFail.adapter.executeControl('sess-owner', uncertainReq);
  assert.equal(uncReplay.ok, false);
  assert.equal(uncReplay.code, 'uncertain_outcome');
  assert.equal(uncReplay.replayed, true);
  assert.equal(uncertainExecs, 1);
  assert.equal(setFailCalls, 2);

  // Default bounded control store fails closed at 500 entries without evicting prior receipts or uncertain tombstones
  let failFirstControl = true;
  const hCap = createHarness({
    provider: {
      async executeCommand() {
        hCap.calls.execute++;
        if (failFirstControl) {
          failFirstControl = false;
          throw Error('post-dispatch fault');
        }
        return { ok: true };
      }
    }
  });

  const firstUncertainReq = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_mode',
    params: { mode: 'HEAT' },
    requestId: 'req-cap-0',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-cap-0' }
  };
  assert.equal((await hCap.adapter.executeControl('sess-owner', firstUncertainReq)).code, 'uncertain_outcome');

  for (let i = 1; i < 500; i++) {
    const requestId = `req-cap-${i}`;
    const res = await hCap.adapter.executeControl('sess-owner', {
      deviceId: 'nest-thermostat-living',
      command: 'thermostat.set_mode',
      params: { mode: 'HEAT' },
      requestId,
      approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId }
    });
    assert.equal(res.ok, true);
  }
  assert.equal(hCap.calls.execute, 500);

  // 501st distinct control fails closed instead of evicting req-cap-0
  const overflowCtrl = await hCap.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_mode',
    params: { mode: 'HEAT' },
    requestId: 'req-cap-500',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-cap-500' }
  });
  assert.equal(overflowCtrl.ok, false);
  assert.equal(overflowCtrl.code, 'storage_unavailable');
  assert.equal(hCap.calls.execute, 500);

  // Original uncertain_outcome tombstone is still retained and replayed (never redispatched)
  const cap0Replay = await hCap.adapter.executeControl('sess-owner', firstUncertainReq);
  assert.equal(cap0Replay.ok, false);
  assert.equal(cap0Replay.code, 'uncertain_outcome');
  assert.equal(cap0Replay.replayed, true);
  assert.equal(hCap.calls.execute, 500);

  // Original successful receipt is also retained
  const cap1Replay = await hCap.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_mode',
    params: { mode: 'HEAT' },
    requestId: 'req-cap-1',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-cap-1' }
  });
  assert.equal(cap1Replay.ok, true);
  assert.equal(cap1Replay.replayed, true);
  assert.equal(hCap.calls.execute, 500);
});

test('retries cover transient reads and safe pre-dispatch errors, while uncertain controls never auto-resend', async () => {
  // Read retries succeed after two transient 503/429 responses
  let readAttempts = 0;
  const hRead = createHarness({
    provider: {
      async getDevice(id) {
        readAttempts++;
        if (readAttempts === 1) throw Object.assign(Error('rate limited'), { status: 429 });
        if (readAttempts === 2) throw Object.assign(Error('temporary'), { status: 503 });
        return hRead.devices.get(id);
      }
    }
  });
  const status = await hRead.adapter.getDeviceStatus('sess-owner', {
    deviceId: 'nest-thermostat-living',
    traits: ['temperature']
  });
  assert.equal(status.ok, true);
  assert.equal(status.traits.temperature.ambientTemperatureCelsius, 21.5);
  assert.equal(readAttempts, 3);
  assert.deepEqual(hRead.calls.sleeps, [10, 20]);

  // Pre-dispatch retryable 429 on control retries safely and succeeds
  let preDispatchAttempts = 0;
  const hPre = createHarness({
    provider: {
      async executeCommand() {
        preDispatchAttempts++;
        if (preDispatchAttempts === 1) {
          throw Object.assign(Error('rate limited before exec'), { status: 429, executed: false });
        }
        return { ok: true };
      }
    }
  });
  const preRes = await hPre.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_eco',
    params: { mode: 'OFF' },
    requestId: 'req-pre-retry',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_eco', requestId: 'req-pre-retry' }
  });
  assert.equal(preRes.ok, true);
  assert.equal(preDispatchAttempts, 2);

  // Explicit non-retryable pre-dispatch rejection returns provider_rejected / device_offline
  const hReject = createHarness({
    provider: {
      async executeCommand() {
        throw Object.assign(Error('device rejected'), { executed: false, retryable: false });
      }
    }
  });
  const rej = await hReject.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_eco',
    params: { mode: 'OFF' },
    requestId: 'req-rej',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_eco', requestId: 'req-rej' }
  });
  assert.equal(rej.ok, false);
  assert.equal(rej.code, 'provider_rejected');

  // Timeout during control dispatch MUST NOT retry; marks uncertain_outcome and blocks replay
  let timeoutExecCalls = 0;
  const hTimeout = createHarness({
    options: { timeoutMs: 50, maxRetries: 2 },
    provider: {
      async executeCommand() {
        timeoutExecCalls++;
        return new Promise(() => {}); // hangs until timeout
      }
    }
  });
  const reqTimeout = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_heat',
    params: { heatCelsius: 21 },
    requestId: 'req-timeout-1',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_heat', requestId: 'req-timeout-1' }
  };
  const uncertain = await hTimeout.adapter.executeControl('sess-owner', reqTimeout);
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.code, 'uncertain_outcome');
  assert.equal(uncertain.retryable, false);
  assert.equal(uncertain.recovery.code, 'verify_device_state_before_retry');
  assert.equal(timeoutExecCalls, 1);

  // Replaying same requestId replays uncertain_outcome without re-dispatching
  const uncertainReplay = await hTimeout.adapter.executeControl('sess-owner', reqTimeout);
  assert.equal(uncertainReplay.code, 'uncertain_outcome');
  assert.equal(uncertainReplay.replayed, true);
  assert.equal(timeoutExecCalls, 1);
});

test('cancellation via AbortSignal and default sleep backoff behave cleanly', async () => {
  const controller = new AbortController();
  controller.abort();
  const h = createHarness();
  const preCancelled = await h.adapter.listDevices('sess-owner', { signal: controller.signal });
  assert.equal(preCancelled.ok, false);
  assert.equal(preCancelled.code, 'cancelled');
  assert.equal(h.calls.list, 0);

  // Cancel during defaultSleep backoff between retries
  const midController = new AbortController();
  let attempts = 0;
  const hRealSleep = createHomeHubNestAdapter({
    enabled: true,
    provider: {
      async listDevices() {
        attempts++;
        setTimeout(() => midController.abort(), 5);
        throw Object.assign(Error('transient'), { status: 503 });
      },
      async getDevice() {
        return null;
      },
      async executeCommand() {
        return {};
      }
    },
    authenticate: async () => ({ id: 'owner-1', role: 'owner' }),
    authorizeDevice: async () => true,
    verifyApproval: async () => true,
    timeoutMs: 200,
    maxRetries: 2,
    retryDelayMs: 100
  });
  const cancelledDuringBackoff = await hRealSleep.listDevices('s', { signal: midController.signal });
  assert.equal(cancelledDuringBackoff.ok, false);
  assert.equal(cancelledDuringBackoff.code, 'cancelled');
  assert.equal(attempts, 1);

  // Cancel before executeCommand after getDevice succeeds -> cancelled (not uncertain)
  const preExecAbort = new AbortController();
  const hPreExec = createHarness({
    options: {
      verifyApproval: async () => {
        preExecAbort.abort();
        return true;
      }
    }
  });
  const cancelledPreExec = await hPreExec.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_eco',
    params: { mode: 'OFF' },
    requestId: 'req-abort-pre',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_eco', requestId: 'req-abort-pre' },
    signal: preExecAbort.signal
  });
  assert.equal(cancelledPreExec.ok, false);
  assert.equal(cancelledPreExec.code, 'cancelled');
  assert.equal(cancelledPreExec.error, 'Request cancelled before dispatch');
  assert.equal(hPreExec.calls.execute, 0);

  // Read whose provider ignores signal settles immediately with cancelled on abort (well before timeoutMs)
  const readAbort = new AbortController();
  let markReadStarted;
  const readStarted = new Promise(resolve => {
    markReadStarted = resolve;
  });
  let resolveIgnoredRead;
  let readChildSignal;
  let readCalls = 0;
  const hIgnoredRead = createHarness({
    options: { timeoutMs: 2000 },
    provider: {
      getDevice(_id, ctx) {
        readCalls++;
        readChildSignal = ctx.signal;
        markReadStarted();
        return new Promise(resolve => {
          resolveIgnoredRead = resolve;
        });
      }
    }
  });
  const readStart = Date.now();
  const readPromise = hIgnoredRead.adapter.getDeviceStatus('sess-owner', {
    deviceId: 'nest-thermostat-living',
    signal: readAbort.signal
  });
  await readStarted;
  readAbort.abort();
  const cancelledRead = await readPromise;
  assert.equal(cancelledRead.ok, false);
  assert.equal(cancelledRead.code, 'cancelled');
  assert.equal(readChildSignal.aborted, true);
  assert.equal(readCalls, 1);
  assert.ok(Date.now() - readStart < 1000);
  resolveIgnoredRead(thermostatFixture());

  // Media call whose provider ignores signal settles immediately with cancelled on abort
  const mediaAbort = new AbortController();
  let markMediaStarted;
  const mediaStarted = new Promise(resolve => {
    markMediaStarted = resolve;
  });
  let rejectIgnoredMedia;
  let mediaChildSignal;
  const hIgnoredMedia = createHarness({
    options: { timeoutMs: 2000 },
    provider: {
      getMedia(_req, ctx) {
        mediaChildSignal = ctx.signal;
        markMediaStarted();
        return new Promise((_, reject) => {
          rejectIgnoredMedia = reject;
        });
      }
    }
  });
  const mediaStart = Date.now();
  const mediaPromise = hIgnoredMedia.adapter.requestCameraMedia('sess-owner', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    requestId: 'req-media-abort',
    signal: mediaAbort.signal
  });
  await mediaStarted;
  mediaAbort.abort();
  const cancelledMedia = await mediaPromise;
  assert.equal(cancelledMedia.ok, false);
  assert.equal(cancelledMedia.code, 'cancelled');
  assert.equal(mediaChildSignal.aborted, true);
  assert.ok(Date.now() - mediaStart < 1000);
  // Late provider rejection after cancellation must not surface as an unhandled rejection
  rejectIgnoredMedia(Error('late provider failure'));
  await new Promise(resolve => setImmediate(resolve));

  // Cancellation between scheduling runWithTimeout microtask and invoking executeCommand does not dispatch and releases claim
  const microAbort = new AbortController();
  let releasedMicroClaim = 0;
  let microClaimed = false;
  const hMicroAbort = createHarness({
    options: {
      store: {
        claimControl: async () => {
          microClaimed = true;
          // Schedule abort two microtasks out: after executeControl resumes into runWithTimeout
          // (which queues providerPromise's .then) and before that queued callback runs.
          Promise.resolve().then(() => Promise.resolve().then(() => microAbort.abort()));
          return { status: 'claimed' };
        },
        setControl: async () => {},
        releaseControl: async () => {
          releasedMicroClaim++;
          microClaimed = false;
        },
        consumeConsent: async () => true,
        acceptEvent: async () => ({ status: 'accepted' })
      }
    }
  });
  const microCancelled = await hMicroAbort.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_eco',
    params: { mode: 'OFF' },
    requestId: 'req-micro-abort',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_eco', requestId: 'req-micro-abort' },
    signal: microAbort.signal
  });
  assert.equal(microCancelled.ok, false);
  assert.equal(microCancelled.code, 'cancelled');
  assert.equal(hMicroAbort.calls.execute, 0);
  assert.equal(releasedMicroClaim, 1);
  assert.equal(microClaimed, false);

  // Already-dispatched executeControl whose provider ignores signal settles immediately as uncertain_outcome
  const execAbort = new AbortController();
  let markExecStarted;
  const execStarted = new Promise(resolve => {
    markExecStarted = resolve;
  });
  let resolveIgnoredExec;
  let execChildSignal;
  let execCalls = 0;
  const hIgnoredExec = createHarness({
    options: { timeoutMs: 2000 },
    provider: {
      executeCommand(_req, ctx) {
        execCalls++;
        execChildSignal = ctx.signal;
        markExecStarted();
        return new Promise(resolve => {
          resolveIgnoredExec = resolve;
        });
      }
    }
  });
  const execReq = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_eco',
    params: { mode: 'OFF' },
    requestId: 'req-abort-inflight',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_eco', requestId: 'req-abort-inflight' },
    signal: execAbort.signal
  };
  const execStart = Date.now();
  const execPromise = hIgnoredExec.adapter.executeControl('sess-owner', execReq);
  await execStarted;
  execAbort.abort();
  const abortedExec = await execPromise;
  assert.equal(abortedExec.ok, false);
  assert.equal(abortedExec.code, 'uncertain_outcome');
  assert.equal(abortedExec.retryable, false);
  assert.equal(execChildSignal.aborted, true);
  assert.equal(execCalls, 1);
  assert.ok(Date.now() - execStart < 1000);
  resolveIgnoredExec({ ok: true });

  // Replaying the same requestId preserves uncertain_outcome without re-dispatching
  const abortedReplay = await hIgnoredExec.adapter.executeControl('sess-owner', { ...execReq, signal: undefined });
  assert.equal(abortedReplay.ok, false);
  assert.equal(abortedReplay.code, 'uncertain_outcome');
  assert.equal(abortedReplay.replayed, true);
  assert.equal(execCalls, 1);
});

test('offline devices degrade safely on reads, block controls, and recover once online', async () => {
  const h = createHarness();
  h.devices.set(
    'nest-thermostat-living',
    thermostatFixture({
      traits: {
        ...thermostatFixture().traits,
        'sdm.devices.traits.Connectivity': { status: 'OFFLINE' }
      }
    })
  );

  // Degraded offline status with recovery guidance
  const offlineRead = await h.adapter.getDeviceStatus('sess-owner', {
    deviceId: 'nest-thermostat-living'
  });
  assert.equal(offlineRead.ok, true);
  assert.equal(offlineRead.status, 'offline');
  assert.equal(offlineRead.online, false);
  assert.equal(offlineRead.stale, true);
  assert.equal(offlineRead.recovery.code, 'device_offline');

  // Control blocked without dispatching to provider
  const offlineCtrl = await h.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_heat',
    params: { heatCelsius: 21 },
    requestId: 'req-offline-1',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_heat', requestId: 'req-offline-1' }
  });
  assert.equal(offlineCtrl.ok, false);
  assert.equal(offlineCtrl.code, 'device_offline');
  assert.equal(offlineCtrl.retryable, true);
  assert.equal(h.calls.execute, 0);

  // Device recovers online -> read returns online and control succeeds
  h.devices.set('nest-thermostat-living', thermostatFixture());
  const recoveredRead = await h.adapter.getDeviceStatus('sess-owner', {
    deviceId: 'nest-thermostat-living'
  });
  assert.equal(recoveredRead.status, 'online');
  assert.equal(recoveredRead.online, true);

  const recoveredCtrl = await h.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_heat',
    params: { heatCelsius: 21 },
    requestId: 'req-offline-1',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_heat', requestId: 'req-offline-1' }
  });
  assert.equal(recoveredCtrl.ok, true);
  assert.equal(h.calls.execute, 1);

  // Provider throwing device_offline on getDevice or pre-dispatch executeCommand maps cleanly
  const hProviderOffline = createHarness({
    provider: {
      async getDevice() {
        throw Object.assign(Error('unreachable'), { code: 'device_offline' });
      }
    }
  });
  const pOff = await hProviderOffline.adapter.getDeviceStatus('sess-owner', { deviceId: 'nest-thermostat-living' });
  assert.equal(pOff.ok, false);
  assert.equal(pOff.code, 'device_offline');
  assert.equal(pOff.recovery.code, 'device_offline');
});

test('camera media blocks unconsented AI access, enforces single-use consent, and preserves privacy', async () => {
  const h = createHarness();

  // Invalid media request
  assert.equal(
    (await h.adapter.requestCameraMedia('sess-owner', { deviceId: 'nest-cam-porch', mediaKind: 'raw_video', requestId: 'm0' })).code,
    'invalid_request'
  );

  // Non-camera device rejects media trait
  assert.equal(
    (await h.adapter.requestCameraMedia('sess-owner', { deviceId: 'nest-thermostat-living', mediaKind: 'snapshot', requestId: 'm1' })).code,
    'unsupported_trait'
  );

  // AI caller attempting to bypass consent via purpose:'member_view' is still blocked
  const aiBypass = await h.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'member_view',
    requestId: 'm-ai-bypass'
  });
  assert.equal(aiBypass.ok, false);
  assert.equal(aiBypass.code, 'media_consent_required');
  assert.equal(h.calls.media, 0);

  // Human requesting ai_analysis without consent is blocked
  const missingConsent = await h.adapter.requestCameraMedia('sess-owner', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    requestId: 'm-no-consent'
  });
  assert.equal(missingConsent.code, 'media_consent_required');

  // Expired consent is blocked
  const expiredConsent = await h.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    requestId: 'm-expired',
    consent: {
      consentId: 'cons-exp',
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      expiresAt: BASE_TIME,
      ownerApproved: true
    }
  });
  assert.equal(expiredConsent.code, 'media_consent_required');

  // Valid per-use consent succeeds ONCE; concurrent + sequential replay both denied
  const validConsent = {
    consentId: 'cons-once-1',
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    expiresAt: BASE_TIME + 60_000,
    ownerApproved: true
  };
  const [aiOne, aiConcurrentReplay] = await Promise.all([
    h.adapter.requestCameraMedia('sess-ai', {
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      requestId: 'm-ai-1',
      consent: validConsent
    }),
    h.adapter.requestCameraMedia('sess-ai', {
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      requestId: 'm-ai-2',
      consent: validConsent
    })
  ]);
  const results = [aiOne, aiConcurrentReplay];
  assert.equal(results.filter(r => r.ok === true).length, 1);
  assert.equal(results.filter(r => r.code === 'media_consent_required').length, 1);
  assert.equal(h.calls.media, 1);

  const okRes = results.find(r => r.ok);
  assert.equal(okRes.private, true);
  assert.equal(okRes.noCache, true);
  assert.equal(okRes.purpose, 'ai_analysis');

  // Offline camera does NOT burn a fresh single-use consent
  h.devices.set('nest-cam-porch', cameraFixture({ online: false }));
  const freshConsent = { ...validConsent, consentId: 'cons-once-2' };
  const offlineMedia = await h.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    requestId: 'm-ai-off',
    consent: freshConsent
  });
  assert.equal(offlineMedia.code, 'device_offline');

  // Once camera is back online, the unburned freshConsent still works once
  h.devices.set('nest-cam-porch', cameraFixture({ online: true }));
  const recoveredMedia = await h.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    requestId: 'm-ai-rec',
    consent: freshConsent
  });
  assert.equal(recoveredMedia.ok, true);

  // Authorized human member_view succeeds without AI consent; child denied private camera
  const humanMedia = await h.adapter.requestCameraMedia('sess-owner', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'live_stream',
    requestId: 'm-human-1'
  });
  assert.equal(humanMedia.ok, true);
  assert.equal(humanMedia.purpose, 'member_view');

  const childMedia = await h.adapter.requestCameraMedia('sess-child', {
    deviceId: 'nest-cam-parents',
    mediaKind: 'snapshot',
    requestId: 'm-child-deny'
  });
  assert.equal(childMedia.code, 'forbidden');

  // Audit logs contain zero stream URLs or secrets
  assert.doesNotMatch(JSON.stringify(h.auditLogs), /rtsps:\/\/|must-never-appear|TOPSECRET|cons-once/);

  // Provider without getMedia fails closed
  const noMediaProvider = createHarness({ provider: { getMedia: undefined } });
  assert.equal(
    (await noMediaProvider.adapter.requestCameraMedia('sess-owner', {
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      requestId: 'm-unsupported'
    })).code,
    'unsupported_trait'
  );

  // Alexa bridge device with camera trait is blocked by bridge_disabled when alexaBridgeEnabled is false
  let alexaAuthzCalls = 0;
  let alexaConsentCalls = 0;
  const hAlexaCam = createHarness({
    options: {
      authorizeDevice: async () => {
        alexaAuthzCalls++;
        return true;
      },
      verifyMediaConsent: async () => {
        alexaConsentCalls++;
        return true;
      }
    }
  });
  hAlexaCam.devices.set(
    'ha-alexa-cam',
    cameraFixture({ id: 'ha-alexa-cam', provider: PROVIDERS.HOME_ASSISTANT_ALEXA })
  );
  const alexaCamBlocked = await hAlexaCam.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'ha-alexa-cam',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    requestId: 'm-alexa-cam',
    consent: {
      consentId: 'cons-alexa-cam',
      deviceId: 'ha-alexa-cam',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      expiresAt: BASE_TIME + 60_000,
      ownerApproved: true
    }
  });
  assert.equal(alexaCamBlocked.ok, false);
  assert.equal(alexaCamBlocked.code, 'bridge_disabled');
  assert.equal(alexaAuthzCalls, 0);
  assert.equal(alexaConsentCalls, 0);
  assert.equal(hAlexaCam.calls.media, 0);

  // Mutating consent object while verifyMediaConsent is pending cannot bypass single-use consumption
  const mutableConsent = {
    consentId: 'cons-original-1',
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    expiresAt: BASE_TIME + 60_000,
    ownerApproved: true
  };
  let releaseVerify;
  const verifyPending = new Promise(resolve => {
    releaseVerify = resolve;
  });
  let verifyStarted;
  const verifyEntered = new Promise(resolve => {
    verifyStarted = resolve;
  });
  const hMutate = createHarness({
    options: {
      verifyMediaConsent: async ({ consent }) => {
        verifyStarted();
        await verifyPending;
        return consent.ownerApproved === true && consent.consentId === 'cons-original-1';
      }
    }
  });
  const firstMutatePromise = hMutate.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    requestId: 'm-mutate-1',
    consent: mutableConsent
  });
  await verifyEntered;
  // Caller mutates consentId and expiresAt mid-verification
  mutableConsent.consentId = 'cons-decoy-999';
  mutableConsent.expiresAt = BASE_TIME + 999_999;
  releaseVerify();
  const firstMutateRes = await firstMutatePromise;
  assert.equal(firstMutateRes.ok, true);
  // Replaying the original consentId must be rejected because the frozen snapshot consumed 'cons-original-1'
  const replayOriginal = await hMutate.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    requestId: 'm-mutate-2',
    consent: {
      consentId: 'cons-original-1',
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      expiresAt: BASE_TIME + 60_000,
      ownerApproved: true
    }
  });
  assert.equal(replayOriginal.ok, false);
  assert.equal(replayOriginal.code, 'media_consent_required');
  assert.equal(hMutate.calls.media, 1);

  // AI actor supplying purpose:'member_view' still passes effective purpose:'ai_analysis' to authorizeDevice
  const seenPurposes = [];
  const hPolicyAi = createHarness({
    options: {
      authorizeDevice: async ({ purpose }) => {
        seenPurposes.push(purpose);
        return purpose === 'member_view';
      }
    }
  });
  const aiDeniedByPolicy = await hPolicyAi.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'member_view',
    requestId: 'm-ai-policy-purpose',
    consent: {
      consentId: 'cons-ai-policy',
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      expiresAt: BASE_TIME + 60_000,
      ownerApproved: true
    }
  });
  assert.equal(aiDeniedByPolicy.ok, false);
  assert.equal(aiDeniedByPolicy.code, 'forbidden');
  assert.deepEqual(seenPurposes, ['ai_analysis']);
  assert.equal(hPolicyAi.calls.media, 0);
});

test('camera media consent rechecks expiry across async hooks and retains unexpired IDs at capacity', async () => {
  // Token expiring while verifyMediaConsent is pending must be denied without calling provider
  let hVerifyExp;
  hVerifyExp = createHarness({
    options: {
      verifyMediaConsent: async () => {
        hVerifyExp.advance(60_000);
        return true;
      }
    }
  });
  const expiredInVerify = await hVerifyExp.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    requestId: 'm-exp-verify',
    consent: {
      consentId: 'cons-exp-verify',
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      expiresAt: BASE_TIME + 30_000,
      ownerApproved: true
    }
  });
  assert.equal(expiredInVerify.ok, false);
  assert.equal(expiredInVerify.code, 'media_consent_required');
  assert.equal(hVerifyExp.calls.media, 0);

  // Token expiring while consumeConsent is pending must be denied before provider.getMedia
  let hConsumeExp;
  let seenConsumeArgs = null;
  hConsumeExp = createHarness({
    options: {
      store: {
        claimControl: async () => ({ status: 'claimed' }),
        setControl: async () => {},
        releaseControl: async () => {},
        consumeConsent: async (id, expiresAt, currentTime) => {
          seenConsumeArgs = { id, expiresAt, currentTime };
          hConsumeExp.advance(60_000);
          return true;
        },
        acceptEvent: async () => ({ status: 'accepted' })
      }
    }
  });
  const expiredInConsume = await hConsumeExp.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    requestId: 'm-exp-consume',
    consent: {
      consentId: 'cons-exp-consume',
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      expiresAt: BASE_TIME + 30_000,
      ownerApproved: true
    }
  });
  assert.equal(expiredInConsume.ok, false);
  assert.equal(expiredInConsume.code, 'media_consent_required');
  assert.equal(hConsumeExp.calls.media, 0);
  assert.deepEqual(seenConsumeArgs, {
    id: 'cons-exp-consume',
    expiresAt: BASE_TIME + 30_000,
    currentTime: BASE_TIME
  });

  // Default consent store fails closed at 500 unexpired tokens without evicting live consent IDs
  const hCap = createHarness();
  for (let i = 0; i < 500; i++) {
    const res = await hCap.adapter.requestCameraMedia('sess-ai', {
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      requestId: `m-cap-${i}`,
      consent: {
        consentId: `cons-cap-${i}`,
        deviceId: 'nest-cam-porch',
        mediaKind: 'snapshot',
        purpose: 'ai_analysis',
        expiresAt: BASE_TIME + 60_000,
        ownerApproved: true
      }
    });
    assert.equal(res.ok, true);
  }
  assert.equal(hCap.calls.media, 500);

  // 501st distinct unexpired token fails closed instead of evicting cons-cap-0
  const overflowConsent = await hCap.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    requestId: 'm-cap-500',
    consent: {
      consentId: 'cons-cap-500',
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      expiresAt: BASE_TIME + 60_000,
      ownerApproved: true
    }
  });
  assert.equal(overflowConsent.ok, false);
  assert.equal(overflowConsent.code, 'storage_unavailable');
  assert.equal(hCap.calls.media, 500);

  // Replaying cons-cap-0 while still unexpired is STILL denied (was never evicted)
  const replayFirst = await hCap.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    requestId: 'm-cap-0-replay',
    consent: {
      consentId: 'cons-cap-0',
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      expiresAt: BASE_TIME + 60_000,
      ownerApproved: true
    }
  });
  assert.equal(replayFirst.ok, false);
  assert.equal(replayFirst.code, 'media_consent_required');
  assert.equal(hCap.calls.media, 500);

  // Once prior tokens expire, expired tombstones are pruned and a fresh token succeeds
  hCap.advance(60_000);
  const afterExpiry = await hCap.adapter.requestCameraMedia('sess-ai', {
    deviceId: 'nest-cam-porch',
    mediaKind: 'snapshot',
    purpose: 'ai_analysis',
    requestId: 'm-cap-after-expiry',
    consent: {
      consentId: 'cons-cap-fresh',
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      expiresAt: BASE_TIME + 120_000,
      ownerApproved: true
    }
  });
  assert.equal(afterExpiry.ok, true);
  assert.equal(hCap.calls.media, 501);
});

test('ingestEvent rejects stale, future-skewed, out-of-order, duplicate, and unsupported events and strips media', async () => {
  const h = createHarness();

  // Invalid payloads and prototype-property trait names fail closed
  assert.equal((await h.adapter.ingestEvent(null)).code, 'invalid_event');
  assert.equal((await h.adapter.ingestEvent({ eventId: 'e1', deviceId: 'nest-cam-porch', trait: 'unknown_trait', timestamp: BASE_TIME })).code, 'unsupported_trait');
  for (const protoTrait of ['constructor', 'toString', '__proto__']) {
    const res = await h.adapter.ingestEvent({
      eventId: `evt-proto-${protoTrait}`,
      deviceId: 'nest-cam-porch',
      trait: protoTrait,
      timestamp: BASE_TIME
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'unsupported_trait');
  }

  // Stale event (older than 5 min maxEventAgeMs)
  const stale = await h.adapter.ingestEvent({
    eventId: 'evt-stale',
    deviceId: 'nest-thermostat-living',
    trait: 'sdm.devices.traits.Temperature',
    timestamp: BASE_TIME - 301_000,
    data: { ambientTemperatureCelsius: 19 }
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'stale_event');

  // Future-skewed event
  const future = await h.adapter.ingestEvent({
    eventId: 'evt-future',
    deviceId: 'nest-thermostat-living',
    trait: 'temperature',
    timestamp: BASE_TIME + 120_000
  });
  assert.equal(future.code, 'stale_event');

  // Unparseable timestamp
  const badTs = await h.adapter.ingestEvent({
    eventId: 'evt-badts',
    deviceId: 'nest-thermostat-living',
    trait: 'temperature',
    timestamp: 'not-a-date'
  });
  assert.equal(badTs.code, 'stale_event');

  // Valid camera motion event applies strict allowlist, stripping URLs/secrets even in benign keys
  const camEvt = await h.adapter.ingestEvent({
    eventId: 'evt-cam-1',
    deviceId: 'nest-cam-porch',
    trait: 'sdm.devices.traits.CameraPerson',
    timestamp: new Date(BASE_TIME - 10_000).toISOString(),
    data: {
      eventSessionId: 'sess-123',
      confidence: 0.92,
      active: true,
      description: 'rtsps://private.example/stream?token=secret',
      imageUrl: 'https://private.example/frame.jpg',
      accessToken: 'secret-token',
      nestedIgnored: { a: 1 }
    }
  });
  assert.equal(camEvt.ok, true);
  assert.equal(camEvt.event.trait, 'camera_person');
  assert.equal(camEvt.event.hasMedia, true);
  assert.equal(camEvt.event.mediaExposed, false);
  assert.deepEqual(camEvt.event.data, { eventSessionId: 'sess-123', confidence: 0.92, active: true });
  assert.doesNotMatch(JSON.stringify(camEvt), /private\.example|secret-token|rtsps:\/\/|token=secret/);

  // Trait-specific allowlists and string validators strip non-allowlisted keys and unsafe strings
  const traitCases = [
    ['connectivity', { status: 'ONLINE', description: 'https://private.example/x' }, { status: 'ONLINE' }],
    ['temperature', { ambientTemperatureCelsius: 21.5, description: 'rtsps://secret' }, { ambientTemperatureCelsius: 21.5 }],
    ['humidity', { ambientHumidityPercent: 45, note: 'token=abc' }, { ambientHumidityPercent: 45 }],
    ['thermostat_mode', { mode: 'HEAT', extra: 'x' }, { mode: 'HEAT' }],
    ['thermostat_hvac', { status: 'HEATING', extra: 'x' }, { status: 'HEATING' }],
    ['thermostat_eco', { mode: 'MANUAL_ECO', heatCelsius: 16, coolCelsius: 27, extra: 'x' }, { mode: 'MANUAL_ECO', heatCelsius: 16, coolCelsius: 27 }],
    ['thermostat_setpoint', { heatCelsius: 20, coolCelsius: 25, extra: 'x' }, { heatCelsius: 20, coolCelsius: 25 }],
    ['fan', { timerMode: 'ON', timerTimeout: '2026-12-06T23:30:00Z', extra: 'x' }, { timerMode: 'ON', timerTimeout: '2026-12-06T23:30:00Z' }],
    ['info', { customName: '  Living Room  ', description: 'https://evil.example' }, { customName: 'Living Room' }],
    ['alexa_routine', { routineId: 'bedtime-1', status: 'triggered', extra: 'secret' }, { routineId: 'bedtime-1', status: 'triggered' }],
    ['alexa_announcement', { status: 'sent', message: 'Private family announcement' }, { status: 'sent' }]
  ];
  let caseOffset = 0;
  for (const [trait, data, expected] of traitCases) {
    caseOffset++;
    const res = await h.adapter.ingestEvent({
      eventId: `evt-allow-${caseOffset}`,
      deviceId: 'nest-thermostat-living',
      trait,
      timestamp: BASE_TIME - 5000 + caseOffset,
      data
    });
    assert.equal(res.ok, true, `expected ${trait} event accepted`);
    assert.deepEqual(res.event.data, expected, `unexpected sanitized data for ${trait}`);
  }

  // Unsafe strings in retained fields (URLs/schemes/tokens/control chars) and invalid values are dropped
  const unsafeStrings = [
    ['info', { customName: 'rtsps://private.example/stream?token=secret' }],
    ['info', { customName: 'data:image/png;base64,AAAA' }],
    ['info', { customName: 'Room\nInjected' }],
    ['info', { customName: 123 }],
    ['fan', { timerMode: 'INVALID', timerTimeout: 'rtsps://private.example/fan' }],
    ['camera_motion', { eventSessionId: 'bad id', confidence: 1.5, active: 'yes', description: 'https://private.example' }],
    ['connectivity', { status: 'MAYBE' }],
    ['temperature', { ambientTemperatureCelsius: NaN }],
    ['humidity', { ambientHumidityPercent: Infinity }],
    ['thermostat_mode', { mode: 'TURBO' }],
    ['thermostat_hvac', { status: 'MELTING' }],
    ['thermostat_eco', { mode: 'BAD', heatCelsius: '20', coolCelsius: NaN }],
    ['thermostat_setpoint', { heatCelsius: NaN, coolCelsius: Infinity }],
    ['alexa_routine', { routineId: 'bad id', status: 'unknown' }],
    ['alexa_announcement', { status: 'queued', message: 'secret' }],
    ['camera_event_image', null]
  ];
  for (const [trait, data] of unsafeStrings) {
    caseOffset++;
    const res = await h.adapter.ingestEvent({
      eventId: `evt-unsafe-${caseOffset}`,
      deviceId: 'nest-thermostat-2020',
      trait,
      timestamp: BASE_TIME - 5000 + caseOffset,
      data
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.event.data, {}, `expected empty sanitized data for unsafe ${trait}`);
  }

  // Duplicate eventId rejected
  const dup = await h.adapter.ingestEvent({
    eventId: 'evt-cam-1',
    deviceId: 'nest-cam-porch',
    trait: 'camera_person',
    timestamp: BASE_TIME - 5_000
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'duplicate_event');

  // Out-of-order older timestamp for same device+trait rejected as stale
  const outOfOrder = await h.adapter.ingestEvent({
    eventId: 'evt-cam-2',
    deviceId: 'nest-cam-porch',
    trait: 'camera_person',
    timestamp: BASE_TIME - 15_000
  });
  assert.equal(outOfOrder.ok, false);
  assert.equal(outOfOrder.code, 'stale_event');

  // Newer timestamp accepted
  const newer = await h.adapter.ingestEvent({
    eventId: 'evt-cam-3',
    deviceId: 'nest-cam-porch',
    trait: 'camera_person',
    timestamp: BASE_TIME - 2_000
  });
  assert.equal(newer.ok, true);

  // Concurrent duplicate deliveries accept exactly one and reject the duplicate
  const dupPayload = {
    eventId: 'evt-concurrent-dup',
    deviceId: 'nest-cam-porch',
    trait: 'camera_motion',
    timestamp: BASE_TIME - 1_000,
    data: { eventSessionId: 'sess-conc', active: true }
  };
  const concurrentDupResults = await Promise.all([
    h.adapter.ingestEvent(dupPayload),
    h.adapter.ingestEvent(dupPayload)
  ]);
  assert.equal(concurrentDupResults.filter(r => r.ok === true).length, 1);
  assert.equal(concurrentDupResults.filter(r => r.code === 'duplicate_event').length, 1);

  // Mutating event immediately after calling ingestEvent cannot leak unvalidated IDs or URLs
  const mutableEvt = {
    eventId: 'evt-mut-orig',
    deviceId: 'nest-cam-porch',
    trait: 'camera_motion',
    timestamp: BASE_TIME - 500,
    data: { eventSessionId: 'sess-orig', active: true }
  };
  const mutPromise = h.adapter.ingestEvent(mutableEvt);
  mutableEvt.eventId = 'rtsps://private.example/mutated-id';
  mutableEvt.deviceId = 'rtsps://private.example/mutated-dev';
  mutableEvt.data = { eventSessionId: 'rtsps://private.example/stream?token=secret', active: false };
  const mutRes = await mutPromise;
  assert.equal(mutRes.ok, true);
  assert.equal(mutRes.event.eventId, 'evt-mut-orig');
  assert.equal(mutRes.event.deviceId, 'nest-cam-porch');
  assert.deepEqual(mutRes.event.data, { eventSessionId: 'sess-orig', active: true });
  assert.doesNotMatch(JSON.stringify(mutRes), /rtsps:\/\/|mutated|token=secret/);
  assert.doesNotMatch(JSON.stringify(h.auditLogs.at(-1)), /rtsps:\/\/|mutated/);

  // Concurrent out-of-order deliveries never regress the watermark
  const [concNewer, concOlder] = await Promise.all([
    h.adapter.ingestEvent({
      eventId: 'evt-conc-new',
      deviceId: 'nest-cam-porch',
      trait: 'doorbell_chime',
      timestamp: BASE_TIME - 1_000
    }),
    h.adapter.ingestEvent({
      eventId: 'evt-conc-old',
      deviceId: 'nest-cam-porch',
      trait: 'doorbell_chime',
      timestamp: BASE_TIME - 3_000
    })
  ]);
  assert.equal(concNewer.ok, true);
  assert.equal(concOlder.ok, false);
  assert.equal(concOlder.code, 'stale_event');
  // Intermediate timestamp after concurrent burst is also rejected (watermark stayed at BASE_TIME - 1_000)
  const concMid = await h.adapter.ingestEvent({
    eventId: 'evt-conc-mid',
    deviceId: 'nest-cam-porch',
    trait: 'doorbell_chime',
    timestamp: BASE_TIME - 2_000
  });
  assert.equal(concMid.ok, false);
  assert.equal(concMid.code, 'stale_event');

  // Async custom store concurrent deliveries remain serialized so duplicates and watermark regressions cannot occur
  const asyncEvents = new Set();
  const asyncWatermarks = new Map();
  const hAsyncStore = createHarness({
    options: {
      store: {
        claimControl: async () => ({ status: 'claimed' }),
        setControl: async () => {},
        releaseControl: async () => {},
        consumeConsent: async () => true,
        acceptEvent: async ({ eventId, watermarkKey, timestamp }) => {
          const seen = asyncEvents.has(eventId);
          await Promise.resolve();
          if (seen) return { status: 'duplicate' };
          const last = asyncWatermarks.get(watermarkKey) ?? null;
          await Promise.resolve();
          if (last !== null && timestamp <= last) return { status: 'stale' };
          asyncEvents.add(eventId);
          asyncWatermarks.set(watermarkKey, timestamp);
          return { status: 'accepted' };
        }
      }
    }
  });
  const [asyncDup1, asyncDup2] = await Promise.all([
    hAsyncStore.adapter.ingestEvent({
      eventId: 'evt-async-dup',
      deviceId: 'nest-cam-porch',
      trait: 'camera_sound',
      timestamp: BASE_TIME - 1_000
    }),
    hAsyncStore.adapter.ingestEvent({
      eventId: 'evt-async-dup',
      deviceId: 'nest-cam-porch',
      trait: 'camera_sound',
      timestamp: BASE_TIME - 1_000
    })
  ]);
  assert.equal([asyncDup1, asyncDup2].filter(r => r.ok === true).length, 1);
  assert.equal([asyncDup1, asyncDup2].filter(r => r.code === 'duplicate_event').length, 1);

  const [asyncNew, asyncOld] = await Promise.all([
    hAsyncStore.adapter.ingestEvent({
      eventId: 'evt-async-new',
      deviceId: 'nest-thermostat-living',
      trait: 'humidity',
      timestamp: BASE_TIME - 500
    }),
    hAsyncStore.adapter.ingestEvent({
      eventId: 'evt-async-old',
      deviceId: 'nest-thermostat-living',
      trait: 'humidity',
      timestamp: BASE_TIME - 2_000
    })
  ]);
  assert.equal(asyncNew.ok, true);
  assert.equal(asyncOld.code, 'stale_event');
  assert.equal(asyncWatermarks.get('nest-thermostat-living:humidity'), BASE_TIME - 500);

  // Transient acceptEvent failure returns storage_unavailable and does not poison subsequent events
  let throwOnce = true;
  const hFlakyEventStore = createHarness({
    options: {
      store: {
        claimControl: async () => ({ status: 'claimed' }),
        setControl: async () => {},
        releaseControl: async () => {},
        consumeConsent: async () => true,
        acceptEvent: async () => {
          if (throwOnce) {
            throwOnce = false;
            throw Error('transient db glitch');
          }
          return { status: 'accepted' };
        }
      }
    }
  });
  const flakyFail = await hFlakyEventStore.adapter.ingestEvent({
    eventId: 'evt-flaky-1',
    deviceId: 'nest-thermostat-living',
    trait: 'temperature',
    timestamp: BASE_TIME - 100
  });
  assert.equal(flakyFail.code, 'storage_unavailable');
  const flakyRecover = await hFlakyEventStore.adapter.ingestEvent({
    eventId: 'evt-flaky-2',
    deviceId: 'nest-thermostat-living',
    trait: 'temperature',
    timestamp: BASE_TIME
  });
  assert.equal(flakyRecover.ok, true);

  // Event store capacity exhaustion fails closed without evicting live event tombstones or watermarks
  const hCap = createHarness();
  for (let i = 0; i < 500; i++) {
    const res = await hCap.adapter.ingestEvent({
      eventId: `evt-cap-${i}`,
      deviceId: `dev-cap-${i}`,
      trait: 'temperature',
      timestamp: BASE_TIME - 10_000 + i
    });
    assert.equal(res.ok, true);
  }
  // 501st live event fails closed with storage_unavailable
  const overflowEvt = await hCap.adapter.ingestEvent({
    eventId: 'evt-cap-overflow',
    deviceId: 'dev-cap-0',
    trait: 'temperature',
    timestamp: BASE_TIME
  });
  assert.equal(overflowEvt.ok, false);
  assert.equal(overflowEvt.code, 'storage_unavailable');
  // Live tombstone evt-cap-0 was NOT evicted
  assert.equal(
    (await hCap.adapter.ingestEvent({
      eventId: 'evt-cap-0',
      deviceId: 'dev-cap-0',
      trait: 'temperature',
      timestamp: BASE_TIME
    })).code,
    'duplicate_event'
  );
  // Live watermark for dev-cap-0 was NOT evicted
  assert.equal(
    (await hCap.adapter.ingestEvent({
      eventId: 'evt-cap-stale-check',
      deviceId: 'dev-cap-0',
      trait: 'temperature',
      timestamp: BASE_TIME - 10_000
    })).code,
    'stale_event'
  );
  // After maxEventAgeMs passes, expired event tombstones are pruned, but 500 live watermarks remain protected
  hCap.advance(301_000);
  // New 501st watermark key still fails closed instead of evicting an existing watermark
  const watermarkOverflow = await hCap.adapter.ingestEvent({
    eventId: 'evt-wm-overflow',
    deviceId: 'dev-cap-500',
    trait: 'temperature',
    timestamp: BASE_TIME + 301_000
  });
  assert.equal(watermarkOverflow.ok, false);
  assert.equal(watermarkOverflow.code, 'storage_unavailable');
  // Existing watermark key with a newer timestamp succeeds once expired event tombstones are pruned
  const afterPrune = await hCap.adapter.ingestEvent({
    eventId: 'evt-after-prune',
    deviceId: 'dev-cap-0',
    trait: 'temperature',
    timestamp: BASE_TIME + 301_000
  });
  assert.equal(afterPrune.ok, true);
});

test('provider errors, storage failures, and failing audit sinks degrade safely without repeating mutations', async () => {
  // Failing audit sink does not break or repeat a successful control
  const hAuditFail = createHarness({
    options: {
      audit: async () => {
        throw Error('audit sink offline');
      }
    }
  });
  const okWithBrokenAudit = await hAuditFail.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_mode',
    params: { mode: 'COOL' },
    requestId: 'req-audit-fail',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-audit-fail' }
  });
  assert.equal(okWithBrokenAudit.ok, true);
  assert.equal(hAuditFail.calls.execute, 1);

  // Storage failures fail closed on reads/checks and do not repeat confirmed provider mutations
  const brokenStore = {
    claimControl: async () => {
      throw Error('db down');
    },
    setControl: async () => {
      throw Error('db down');
    },
    releaseControl: async () => {
      throw Error('db down');
    },
    consumeConsent: async () => {
      throw Error('db down');
    },
    acceptEvent: async () => {
      throw Error('db down');
    }
  };
  const hBrokenStore = createHarness({ options: { store: brokenStore } });
  assert.equal(
    (await hBrokenStore.adapter.executeControl('sess-owner', {
      deviceId: 'nest-thermostat-living',
      command: 'thermostat.set_mode',
      params: { mode: 'HEAT' },
      requestId: 'req-store-fail',
      approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-store-fail' }
    })).code,
    'storage_unavailable'
  );
  assert.equal(hBrokenStore.calls.execute, 0);

  assert.equal(
    (await hBrokenStore.adapter.requestCameraMedia('sess-ai', {
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      requestId: 'req-media-store',
      consent: {
        consentId: 'cons-store-fail',
        deviceId: 'nest-cam-porch',
        mediaKind: 'snapshot',
        purpose: 'ai_analysis',
        expiresAt: BASE_TIME + 60_000,
        ownerApproved: true
      }
    })).code,
    'storage_unavailable'
  );
  assert.equal(hBrokenStore.calls.media, 0);

  assert.equal(
    (await hBrokenStore.adapter.ingestEvent({
      eventId: 'evt-store-fail',
      deviceId: 'nest-thermostat-living',
      trait: 'temperature',
      timestamp: BASE_TIME
    })).code,
    'storage_unavailable'
  );

  // Missing device / invalid provider payloads / unauthenticated control & media return safe errors
  const hNotFound = createHarness({
    provider: {
      async listDevices() {
        return 'not-an-array';
      },
      async getDevice() {
        return null;
      },
      async getMedia() {
        return { invalid: true };
      }
    }
  });
  assert.equal((await hNotFound.adapter.listDevices('sess-owner')).code, 'provider_unavailable');
  assert.equal((await hNotFound.adapter.getDeviceStatus('sess-owner', { deviceId: 'missing-1' })).code, 'not_found');
  assert.equal(
    (await hNotFound.adapter.executeControl('bad-sess', {
      deviceId: 'missing-1',
      command: 'thermostat.set_mode',
      params: { mode: 'OFF' },
      requestId: 'req-unauth'
    })).code,
    'unauthenticated'
  );
  assert.equal(
    (await hNotFound.adapter.executeControl('sess-owner', {
      deviceId: 'missing-1',
      command: 'thermostat.set_mode',
      params: { mode: 'OFF' },
      requestId: 'req-missing'
    })).code,
    'not_found'
  );
  assert.equal(
    (await hNotFound.adapter.requestCameraMedia('bad-sess', {
      deviceId: 'missing-1',
      mediaKind: 'snapshot',
      requestId: 'req-unauth-m'
    })).code,
    'unauthenticated'
  );
  assert.equal(
    (await hNotFound.adapter.requestCameraMedia('sess-owner', {
      deviceId: 'missing-1',
      mediaKind: 'snapshot',
      requestId: 'req-missing-m'
    })).code,
    'not_found'
  );

  // Malformed entries in listDevices are skipped without failing valid devices
  const hMixed = createHarness({
    provider: {
      async listDevices() {
        return [{ id: 'bad/id', room: 'unknown' }, thermostatFixture()];
      },
      async getMedia() {
        return { bad: 'shape' };
      }
    },
    options: {
      verifyMediaConsent: async () => {
        throw Error('consent check error');
      }
    }
  });
  const mixedList = await hMixed.adapter.listDevices('sess-owner');
  assert.equal(mixedList.ok, true);
  assert.equal(mixedList.devices.length, 1);
  assert.equal(
    (await hMixed.adapter.requestCameraMedia('sess-owner', {
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      requestId: 'req-bad-media'
    })).code,
    'provider_unavailable'
  );
  assert.equal(
    (await hMixed.adapter.requestCameraMedia('sess-ai', {
      deviceId: 'nest-cam-porch',
      mediaKind: 'snapshot',
      purpose: 'ai_analysis',
      requestId: 'req-throw-consent',
      consent: {
        consentId: 'cons-throw',
        deviceId: 'nest-cam-porch',
        mediaKind: 'snapshot',
        purpose: 'ai_analysis',
        expiresAt: BASE_TIME + 60_000
      }
    })).code,
    'media_consent_required'
  );

  // If receipt persistence (setControl) fails after provider executes, return success and retain local receipt
  let setControlCalls = 0;
  const hSetFail = createHarness({
    options: {
      store: {
        claimControl: async () => ({ status: 'claimed' }),
        setControl: async () => {
          setControlCalls++;
          throw Error('write failed');
        },
        releaseControl: async () => {},
        consumeConsent: async () => true,
        acceptEvent: async () => ({ status: 'accepted' })
      }
    }
  });
  const setFailReq = {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_mode',
    params: { mode: 'OFF' },
    requestId: 'req-set-fail',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-set-fail' }
  };
  const okAfterSetFail = await hSetFail.adapter.executeControl('sess-owner', setFailReq);
  assert.equal(okAfterSetFail.ok, true);
  assert.equal(setControlCalls, 1);
  assert.equal(hSetFail.calls.execute, 1);
  const replayAfterSetFail = await hSetFail.adapter.executeControl('sess-owner', setFailReq);
  assert.equal(replayAfterSetFail.ok, true);
  assert.equal(replayAfterSetFail.replayed, true);
  assert.equal(hSetFail.calls.execute, 1);
});
