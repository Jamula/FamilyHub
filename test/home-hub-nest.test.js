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

  assert.throws(() => normalizeNestDevice(null), /Invalid device record/);
  assert.throws(() => normalizeNestDevice({ id: 'bad/id', room: 'family' }), /Invalid device record/);
  assert.throws(() => normalizeNestDevice({ id: 'ok-1', room: 'garage' }), /Invalid device record/);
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

  // All valid Nest control commands succeed with exact approval
  const cases = [
    ['thermostat.set_mode', { mode: 'HEATCOOL' }, 'req-ok-1'],
    ['thermostat.set_heat', { heatCelsius: 20.54 }, 'req-ok-2'],
    ['thermostat.set_cool', { coolCelsius: 24.5 }, 'req-ok-3'],
    ['thermostat.set_range', { heatCelsius: 19, coolCelsius: 24 }, 'req-ok-4'],
    ['thermostat.set_eco', { mode: 'MANUAL_ECO' }, 'req-ok-5'],
    ['fan.set_timer', { timerMode: 'ON', durationSeconds: 900 }, 'req-ok-6'],
    ['fan.set_timer', { timerMode: 'OFF' }, 'req-ok-7']
  ];
  for (const [command, params, requestId] of cases) {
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
    provider: {
      async getDevice(id) {
        preExecAbort.abort();
        return hPreExec.devices.get(id);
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
  assert.equal(hPreExec.calls.execute, 0);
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
});

test('ingestEvent rejects stale, future-skewed, out-of-order, duplicate, and unsupported events and strips media', async () => {
  const h = createHarness();

  // Invalid payloads
  assert.equal((await h.adapter.ingestEvent(null)).code, 'invalid_event');
  assert.equal((await h.adapter.ingestEvent({ eventId: 'e1', deviceId: 'nest-cam-porch', trait: 'unknown_trait', timestamp: BASE_TIME })).code, 'unsupported_trait');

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

  // Valid camera motion event strips sensitive URLs/tokens and keeps media unexposed
  const camEvt = await h.adapter.ingestEvent({
    eventId: 'evt-cam-1',
    deviceId: 'nest-cam-porch',
    trait: 'sdm.devices.traits.CameraPerson',
    timestamp: new Date(BASE_TIME - 10_000).toISOString(),
    data: {
      eventSessionId: 'sess-123',
      confidence: 0.92,
      active: true,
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
  assert.doesNotMatch(JSON.stringify(camEvt), /private\.example|secret-token/);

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
    getControl: async () => {
      throw Error('db down');
    },
    setControl: async () => {
      throw Error('db down');
    },
    consumeConsent: async () => {
      throw Error('db down');
    },
    hasEvent: async () => {
      throw Error('db down');
    },
    getWatermark: async () => null,
    recordEvent: async () => {}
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

  // If receipt persistence (setControl) fails after provider executes, return success without repeating mutation
  let setControlCalls = 0;
  const hSetFail = createHarness({
    options: {
      store: {
        getControl: async () => null,
        setControl: async () => {
          setControlCalls++;
          throw Error('write failed');
        },
        consumeConsent: async () => true,
        hasEvent: async () => false,
        getWatermark: async () => null,
        recordEvent: async () => {}
      }
    }
  });
  const okAfterSetFail = await hSetFail.adapter.executeControl('sess-owner', {
    deviceId: 'nest-thermostat-living',
    command: 'thermostat.set_mode',
    params: { mode: 'OFF' },
    requestId: 'req-set-fail',
    approval: { approved: true, deviceId: 'nest-thermostat-living', command: 'thermostat.set_mode', requestId: 'req-set-fail' }
  });
  assert.equal(okAfterSetFail.ok, true);
  assert.equal(setControlCalls, 1);
  assert.equal(hSetFail.calls.execute, 1);
});
