// Unmounted, default-off Home Hub Nest / Google Home and optional Alexa bridge
// adapter. Host callers must supply verified authentication, default-deny
// per-member/device authorization, explicit control approval, per-use AI camera
// media consent, and verified event ingestion. No live OAuth, Device Access
// registration, payment, public endpoint, or production route is created here.

export const PROVIDERS = Object.freeze({
  NEST_SDM: 'nest-sdm',
  HOME_ASSISTANT_ALEXA: 'home-assistant-alexa'
});

export const NEST_SDM_TRAIT_MAP = Object.freeze({
  'sdm.devices.traits.Info': 'info',
  'sdm.devices.traits.Connectivity': 'connectivity',
  'sdm.devices.traits.Temperature': 'temperature',
  'sdm.devices.traits.Humidity': 'humidity',
  'sdm.devices.traits.ThermostatMode': 'thermostat_mode',
  'sdm.devices.traits.ThermostatHvac': 'thermostat_hvac',
  'sdm.devices.traits.ThermostatEco': 'thermostat_eco',
  'sdm.devices.traits.ThermostatTemperatureSetpoint': 'thermostat_setpoint',
  'sdm.devices.traits.Fan': 'fan',
  'sdm.devices.traits.CameraLiveStream': 'camera_live_stream',
  'sdm.devices.traits.CameraEventImage': 'camera_event_image',
  'sdm.devices.traits.CameraMotion': 'camera_motion',
  'sdm.devices.traits.CameraPerson': 'camera_person',
  'sdm.devices.traits.CameraSound': 'camera_sound',
  'sdm.devices.traits.DoorbellChime': 'doorbell_chime'
});

export const SUPPORTED_TRAITS = Object.freeze([
  ...new Set([
    ...Object.values(NEST_SDM_TRAIT_MAP),
    'alexa_routine',
    'alexa_announcement'
  ])
]);

const SUPPORTED_TRAIT_SET = new Set(SUPPORTED_TRAITS);
const CAMERA_MEDIA_TRAITS = new Set(['camera_live_stream', 'camera_event_image']);
const ROLES = new Set(['owner', 'parent', 'child']);
const ROOMS = new Set(['family', 'parents', 'private', 'exterior']);
const CHILD_ROOMS = new Set(['family', 'exterior']);
const MEDIA_KINDS = Object.freeze({
  snapshot: 'camera_event_image',
  clip_metadata: 'camera_event_image',
  live_stream: 'camera_live_stream'
});
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const THERMOSTAT_MODES = new Set(['HEAT', 'COOL', 'HEATCOOL', 'OFF']);
const ECO_MODES = new Set(['OFF', 'MANUAL_ECO']);
const HVAC_STATUSES = new Set(['HEATING', 'COOLING', 'OFF']);
const FAN_MODES = new Set(['ON', 'OFF']);
const SENSITIVE_KEY = /token|secret|password|credential|auth|cookie|url|uri|endpoint|rtsp|webrtc|sdp|stream|image|clip|frame|recording|media|key/i;

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasExactKeys = (obj, keys) =>
  isObject(obj) && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
const isSafeId = v => typeof v === 'string' && SAFE_ID.test(v);
const isFiniteNumber = v => typeof v === 'number' && Number.isFinite(v);
const inRange = (v, min, max) => isFiniteNumber(v) && v >= min && v <= max;

export const SUPPORTED_COMMANDS = Object.freeze({
  'thermostat.set_mode': Object.freeze({
    provider: PROVIDERS.NEST_SDM,
    requiredTrait: 'thermostat_mode',
    sdmCommand: 'sdm.devices.commands.ThermostatMode.SetMode',
    validate(params) {
      if (!hasExactKeys(params, ['mode']) || !THERMOSTAT_MODES.has(params.mode)) return null;
      return Object.freeze({ mode: params.mode });
    }
  }),
  'thermostat.set_heat': Object.freeze({
    provider: PROVIDERS.NEST_SDM,
    requiredTrait: 'thermostat_setpoint',
    sdmCommand: 'sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat',
    validate(params) {
      if (!hasExactKeys(params, ['heatCelsius']) || !inRange(params.heatCelsius, 10, 30)) return null;
      return Object.freeze({ heatCelsius: Math.round(params.heatCelsius * 10) / 10 });
    }
  }),
  'thermostat.set_cool': Object.freeze({
    provider: PROVIDERS.NEST_SDM,
    requiredTrait: 'thermostat_setpoint',
    sdmCommand: 'sdm.devices.commands.ThermostatTemperatureSetpoint.SetCool',
    validate(params) {
      if (!hasExactKeys(params, ['coolCelsius']) || !inRange(params.coolCelsius, 15, 32)) return null;
      return Object.freeze({ coolCelsius: Math.round(params.coolCelsius * 10) / 10 });
    }
  }),
  'thermostat.set_range': Object.freeze({
    provider: PROVIDERS.NEST_SDM,
    requiredTrait: 'thermostat_setpoint',
    sdmCommand: 'sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange',
    validate(params) {
      if (
        !hasExactKeys(params, ['heatCelsius', 'coolCelsius']) ||
        !inRange(params.heatCelsius, 10, 30) ||
        !inRange(params.coolCelsius, 15, 32) ||
        params.coolCelsius - params.heatCelsius < 1
      ) {
        return null;
      }
      return Object.freeze({
        heatCelsius: Math.round(params.heatCelsius * 10) / 10,
        coolCelsius: Math.round(params.coolCelsius * 10) / 10
      });
    }
  }),
  'thermostat.set_eco': Object.freeze({
    provider: PROVIDERS.NEST_SDM,
    requiredTrait: 'thermostat_eco',
    sdmCommand: 'sdm.devices.commands.ThermostatEco.SetMode',
    validate(params) {
      if (!hasExactKeys(params, ['mode']) || !ECO_MODES.has(params.mode)) return null;
      return Object.freeze({ mode: params.mode });
    }
  }),
  'fan.set_timer': Object.freeze({
    provider: PROVIDERS.NEST_SDM,
    requiredTrait: 'fan',
    sdmCommand: 'sdm.devices.commands.Fan.SetTimer',
    validate(params) {
      if (!isObject(params) || !FAN_MODES.has(params.timerMode)) return null;
      if (params.timerMode === 'OFF') {
        if (!hasExactKeys(params, ['timerMode'])) return null;
        return Object.freeze({ timerMode: 'OFF' });
      }
      if (
        !hasExactKeys(params, ['timerMode', 'durationSeconds']) ||
        !Number.isSafeInteger(params.durationSeconds) ||
        params.durationSeconds < 60 ||
        params.durationSeconds > 43200
      ) {
        return null;
      }
      return Object.freeze({ timerMode: 'ON', durationSeconds: params.durationSeconds });
    }
  }),
  'alexa.trigger_routine': Object.freeze({
    provider: PROVIDERS.HOME_ASSISTANT_ALEXA,
    requiredTrait: 'alexa_routine',
    sdmCommand: null,
    validate(params) {
      if (!hasExactKeys(params, ['routineId']) || !isSafeId(params.routineId)) return null;
      return Object.freeze({ routineId: params.routineId });
    }
  }),
  'alexa.announce': Object.freeze({
    provider: PROVIDERS.HOME_ASSISTANT_ALEXA,
    requiredTrait: 'alexa_announcement',
    sdmCommand: null,
    validate(params) {
      if (!hasExactKeys(params, ['message']) || typeof params.message !== 'string') return null;
      const message = params.message.trim();
      if (!message || message.length > 160 || /[\r\n\0]/.test(message)) return null;
      return Object.freeze({ message });
    }
  })
});

function sanitizeTrait(trait, rawValue) {
  if (!isObject(rawValue)) return Object.freeze({});
  if (trait === 'info') {
    const name = typeof rawValue.customName === 'string' ? rawValue.customName.trim().slice(0, 80) : '';
    return Object.freeze(name ? { customName: name } : {});
  }
  if (trait === 'connectivity') {
    const status = rawValue.status === 'ONLINE' || rawValue.status === 'OFFLINE' ? rawValue.status : 'UNKNOWN';
    return Object.freeze({ status });
  }
  if (trait === 'temperature') {
    return Object.freeze(
      isFiniteNumber(rawValue.ambientTemperatureCelsius)
        ? { ambientTemperatureCelsius: rawValue.ambientTemperatureCelsius }
        : {}
    );
  }
  if (trait === 'humidity') {
    return Object.freeze(
      isFiniteNumber(rawValue.ambientHumidityPercent)
        ? { ambientHumidityPercent: rawValue.ambientHumidityPercent }
        : {}
    );
  }
  if (trait === 'thermostat_mode') {
    const out = {};
    if (THERMOSTAT_MODES.has(rawValue.mode)) out.mode = rawValue.mode;
    if (Array.isArray(rawValue.availableModes)) {
      out.availableModes = Object.freeze(rawValue.availableModes.filter(m => THERMOSTAT_MODES.has(m)));
    }
    return Object.freeze(out);
  }
  if (trait === 'thermostat_hvac') {
    return Object.freeze(HVAC_STATUSES.has(rawValue.status) ? { status: rawValue.status } : {});
  }
  if (trait === 'thermostat_eco') {
    const out = {};
    if (ECO_MODES.has(rawValue.mode)) out.mode = rawValue.mode;
    if (isFiniteNumber(rawValue.heatCelsius)) out.heatCelsius = rawValue.heatCelsius;
    if (isFiniteNumber(rawValue.coolCelsius)) out.coolCelsius = rawValue.coolCelsius;
    return Object.freeze(out);
  }
  if (trait === 'thermostat_setpoint') {
    const out = {};
    if (isFiniteNumber(rawValue.heatCelsius)) out.heatCelsius = rawValue.heatCelsius;
    if (isFiniteNumber(rawValue.coolCelsius)) out.coolCelsius = rawValue.coolCelsius;
    return Object.freeze(out);
  }
  if (trait === 'fan') {
    const out = {};
    if (FAN_MODES.has(rawValue.timerMode)) out.timerMode = rawValue.timerMode;
    if (typeof rawValue.timerTimeout === 'string' && rawValue.timerTimeout.length <= 64) {
      out.timerTimeout = rawValue.timerTimeout;
    }
    return Object.freeze(out);
  }
  if (CAMERA_MEDIA_TRAITS.has(trait)) {
    // Never leak live stream URLs, RTSP/WebRTC endpoints, SDP offers, or image
    // tokens in normalized device status.
    return Object.freeze({ available: true, mediaRedacted: true, requiresExplicitConsent: true });
  }
  return Object.freeze({ supported: true });
}

export function normalizeNestDevice(raw) {
  if (!isObject(raw) || !isSafeId(raw.id) || !ROOMS.has(raw.room)) {
    throw Error('Invalid device record');
  }
  const provider = raw.provider === PROVIDERS.HOME_ASSISTANT_ALEXA
    ? PROVIDERS.HOME_ASSISTANT_ALEXA
    : PROVIDERS.NEST_SDM;
  const traits = {};
  const supported = new Set();
  if (isObject(raw.traits)) {
    for (const [key, value] of Object.entries(raw.traits)) {
      const normalized = NEST_SDM_TRAIT_MAP[key] || (SUPPORTED_TRAIT_SET.has(key) ? key : null);
      if (!normalized) continue;
      supported.add(normalized);
      traits[normalized] = sanitizeTrait(normalized, value);
    }
  }
  if (Array.isArray(raw.supportedTraits)) {
    for (const key of raw.supportedTraits) {
      const normalized = NEST_SDM_TRAIT_MAP[key] || (SUPPORTED_TRAIT_SET.has(key) ? key : null);
      if (normalized) supported.add(normalized);
    }
  }
  const online = raw.online === false || traits.connectivity?.status === 'OFFLINE' ? false : true;
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim().slice(0, 80) : 'unknown';
  const category = typeof raw.category === 'string' && raw.category.trim() ? raw.category.trim().slice(0, 40) : 'unknown';
  const lastSeenAt = Number.isSafeInteger(raw.lastSeenAt) ? raw.lastSeenAt : null;
  return Object.freeze({
    id: raw.id,
    provider,
    model,
    category,
    room: raw.room,
    online,
    lastSeenAt,
    supportedTraits: Object.freeze([...supported].sort()),
    traits: Object.freeze(traits)
  });
}

function offlineRecovery(device) {
  return Object.freeze({
    code: 'device_offline',
    retryAfterMs: 30000,
    lastSeenAt: device?.lastSeenAt ?? null,
    steps: Object.freeze([
      'verify_device_power_and_wifi',
      'check_google_home_connectivity',
      'retry_status_read_before_control'
    ])
  });
}

function uncertainRecovery() {
  return Object.freeze({
    code: 'verify_device_state_before_retry',
    steps: Object.freeze([
      'read_device_status_first',
      'confirm_actual_state',
      'use_new_request_id_and_fresh_approval_if_needed'
    ])
  });
}

function createBoundedStore(limit = 500) {
  const controls = new Map();
  const consents = new Set();
  const events = new Set();
  const watermarks = new Map();
  const capMap = (map, key, val) => {
    if (!map.has(key) && map.size >= limit) map.delete(map.keys().next().value);
    map.set(key, val);
  };
  const capSet = (set, key) => {
    if (!set.has(key) && set.size >= limit) set.delete(set.values().next().value);
    set.add(key);
  };
  return {
    getControl: id => controls.get(id) ?? null,
    setControl: (id, entry) => { capMap(controls, id, entry); },
    consumeConsent: id => {
      if (consents.has(id)) return false;
      capSet(consents, id);
      return true;
    },
    hasEvent: id => events.has(id),
    getWatermark: key => watermarks.get(key) ?? null,
    recordEvent: (id, key, ts) => {
      capSet(events, id);
      capMap(watermarks, key, ts);
    }
  };
}

function defaultSleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(Error('Cancelled'), { code: 'cancelled', preDispatch: true }));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(Error('Cancelled'), { code: 'cancelled', preDispatch: true }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function sanitizeEventPayload(payload) {
  if (!isObject(payload)) return Object.freeze({});
  const safe = {};
  for (const [k, v] of Object.entries(payload)) {
    if (SENSITIVE_KEY.test(k)) continue;
    if (typeof v === 'string' && v.length <= 160) safe[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) safe[k] = v;
    else if (typeof v === 'boolean') safe[k] = v;
  }
  return Object.freeze(safe);
}

function parseTimestamp(value) {
  if (Number.isSafeInteger(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function createHomeHubNestAdapter({
  enabled = false,
  alexaBridgeEnabled = false,
  provider,
  authenticate,
  authorizeDevice,
  verifyApproval,
  verifyMediaConsent,
  audit,
  store,
  now = () => Date.now(),
  sleep = defaultSleep,
  timeoutMs = 5000,
  maxRetries = 2,
  retryDelayMs = 50,
  maxEventAgeMs = 300000,
  maxFutureSkewMs = 60000
} = {}) {
  if (typeof enabled !== 'boolean' || typeof alexaBridgeEnabled !== 'boolean') {
    throw Error('Invalid Home Hub Nest configuration');
  }

  if (!enabled) {
    const disabled = () =>
      Promise.resolve(
        Object.freeze({
          ok: false,
          code: 'disabled',
          error: 'Home Hub Nest integration is disabled'
        })
      );
    return Object.freeze({
      isEnabled: () => false,
      capabilities: () =>
        Object.freeze({
          enabled: false,
          alexaBridgeEnabled: false,
          providers: Object.freeze([]),
          supportedTraits: SUPPORTED_TRAITS,
          supportedCommands: Object.freeze([]),
          mediaRequiresAiConsent: true
        }),
      listDevices: disabled,
      getDeviceStatus: disabled,
      executeControl: disabled,
      requestCameraMedia: disabled,
      ingestEvent: disabled
    });
  }

  if (
    !isObject(provider) ||
    typeof provider.listDevices !== 'function' ||
    typeof provider.getDevice !== 'function' ||
    typeof provider.executeCommand !== 'function' ||
    (provider.getMedia !== undefined && typeof provider.getMedia !== 'function') ||
    typeof authenticate !== 'function' ||
    typeof authorizeDevice !== 'function' ||
    typeof verifyApproval !== 'function' ||
    (verifyMediaConsent !== undefined && typeof verifyMediaConsent !== 'function') ||
    (audit !== undefined && typeof audit !== 'function') ||
    typeof now !== 'function' ||
    typeof sleep !== 'function' ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 30000 ||
    !Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 3 ||
    !Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > 5000 ||
    !Number.isSafeInteger(maxEventAgeMs) || maxEventAgeMs < 1000 || maxEventAgeMs > 86400000 ||
    !Number.isSafeInteger(maxFutureSkewMs) || maxFutureSkewMs < 0 || maxFutureSkewMs > 300000
  ) {
    throw Error('Invalid Home Hub Nest configuration');
  }

  const backingStore = store ?? createBoundedStore();
  if (
    !isObject(backingStore) ||
    typeof backingStore.getControl !== 'function' ||
    typeof backingStore.setControl !== 'function' ||
    typeof backingStore.consumeConsent !== 'function' ||
    typeof backingStore.hasEvent !== 'function' ||
    typeof backingStore.getWatermark !== 'function' ||
    typeof backingStore.recordEvent !== 'function'
  ) {
    throw Error('Invalid Home Hub Nest configuration');
  }

  const inFlightControls = new Map();

  async function emitAudit(fields) {
    if (!audit) return;
    // Allowlist metadata only; never log credentials, params, media, or URLs.
    const record = Object.freeze({
      timestamp: now(),
      operation: fields.operation,
      outcome: fields.outcome,
      code: fields.code ?? null,
      memberId: fields.member?.id ?? null,
      role: fields.member?.role ?? null,
      isAi: fields.member?.isAi === true,
      provider: fields.provider ?? null,
      deviceId: fields.deviceId ?? null,
      room: fields.room ?? null,
      command: fields.command ?? null,
      requestId: fields.requestId ?? null,
      replayed: fields.replayed === true
    });
    try {
      await audit(record);
    } catch {
      // Fail-safe audit: sink failure must never alter or repeat the operation.
    }
  }

  async function resolveMember(session) {
    try {
      const m = await authenticate(session);
      if (!isObject(m) || !isSafeId(m.id) || !ROLES.has(m.role)) return null;
      return Object.freeze({ id: m.id, role: m.role, isAi: m.isAi === true });
    } catch {
      return null;
    }
  }

  async function isAllowed(member, device, action, extra = {}) {
    if (member.role === 'child' && !CHILD_ROOMS.has(device.room)) return false;
    try {
      return (await authorizeDevice({ member, device, action, ...extra })) === true;
    } catch {
      return false;
    }
  }

  async function runWithTimeout(fn, signal) {
    if (signal?.aborted) {
      throw Object.assign(Error('Cancelled'), { code: 'cancelled', preDispatch: true });
    }
    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = () => controller.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(Object.assign(Error('Provider timeout'), { code: 'timeout' }));
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        Promise.resolve().then(() => fn({ signal: controller.signal })),
        timeoutPromise
      ]);
    } catch (err) {
      if (timedOut) throw Object.assign(Error('Provider timeout'), { code: 'timeout' });
      if (signal?.aborted) throw Object.assign(Error('Cancelled'), { code: 'cancelled' });
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
    }
  }

  async function callReadProvider(fn, signal) {
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await runWithTimeout(fn, signal);
      } catch (err) {
        lastError = err;
        const code = err?.code;
        const retryable = code === 'timeout' || err?.retryable === true || err?.status === 429 || err?.status === 503;
        if (!retryable || code === 'cancelled' || code === 'device_offline' || code === 'not_found' || attempt === maxRetries) {
          throw err;
        }
        await sleep(retryDelayMs * (attempt + 1), signal);
      }
    }
    throw lastError;
  }

  async function callMutatingProvider(fn, signal) {
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await runWithTimeout(fn, signal);
      } catch (err) {
        lastError = err;
        const preDispatch = err?.preDispatch === true || err?.executed === false;
        const retryable = preDispatch && (err?.retryable === true || err?.status === 429 || err?.status === 503);
        if (!retryable || attempt === maxRetries) throw err;
        await sleep(retryDelayMs * (attempt + 1), signal);
      }
    }
    throw lastError;
  }

  function mapProviderError(err) {
    if (err?.code === 'cancelled') return { ok: false, code: 'cancelled', error: 'Request cancelled' };
    if (err?.code === 'timeout') return { ok: false, code: 'timeout', error: 'Provider timed out' };
    if (err?.code === 'not_found' || err?.status === 404) return { ok: false, code: 'not_found', error: 'Device unavailable' };
    if (err?.code === 'device_offline') return { ok: false, code: 'device_offline', error: 'Device is offline', retryable: true, recovery: offlineRecovery(null) };
    return { ok: false, code: 'provider_unavailable', error: 'Home Hub provider unavailable' };
  }

  const activeProviders = Object.freeze(
    alexaBridgeEnabled
      ? [PROVIDERS.NEST_SDM, PROVIDERS.HOME_ASSISTANT_ALEXA]
      : [PROVIDERS.NEST_SDM]
  );
  const activeCommands = Object.freeze(
    Object.entries(SUPPORTED_COMMANDS)
      .filter(([, spec]) => alexaBridgeEnabled || spec.provider === PROVIDERS.NEST_SDM)
      .map(([name]) => name)
  );

  return Object.freeze({
    isEnabled: () => true,
    capabilities: () =>
      Object.freeze({
        enabled: true,
        alexaBridgeEnabled,
        providers: activeProviders,
        supportedTraits: SUPPORTED_TRAITS,
        supportedCommands: activeCommands,
        mediaRequiresAiConsent: true
      }),

    async listDevices(session, { signal } = {}) {
      const member = await resolveMember(session);
      if (!member) {
        await emitAudit({ operation: 'list_devices', outcome: 'denied', code: 'unauthenticated' });
        return Object.freeze({ ok: false, code: 'unauthenticated', error: 'Authentication required' });
      }
      let rawList;
      try {
        rawList = await callReadProvider(ctx => provider.listDevices(ctx), signal);
        if (!Array.isArray(rawList)) throw Error('Invalid device list');
      } catch (err) {
        const mapped = mapProviderError(err);
        await emitAudit({ operation: 'list_devices', outcome: 'error', code: mapped.code, member });
        return Object.freeze(mapped);
      }
      const allowed = [];
      for (const raw of rawList) {
        let device;
        try {
          device = normalizeNestDevice(raw);
        } catch {
          continue;
        }
        if (device.provider === PROVIDERS.HOME_ASSISTANT_ALEXA && !alexaBridgeEnabled) continue;
        if (await isAllowed(member, device, 'read')) allowed.push(device);
      }
      await emitAudit({ operation: 'list_devices', outcome: 'allowed', code: 'ok', member });
      return Object.freeze({ ok: true, devices: Object.freeze(allowed) });
    },

    async getDeviceStatus(session, { deviceId, traits, signal } = {}) {
      if (!isSafeId(deviceId) || (traits !== undefined && (!Array.isArray(traits) || !traits.length || traits.some(t => typeof t !== 'string')))) {
        return Object.freeze({ ok: false, code: 'invalid_request', error: 'Invalid status request' });
      }
      const member = await resolveMember(session);
      if (!member) {
        await emitAudit({ operation: 'get_status', outcome: 'denied', code: 'unauthenticated', deviceId });
        return Object.freeze({ ok: false, code: 'unauthenticated', error: 'Authentication required' });
      }
      let device;
      try {
        const raw = await callReadProvider(ctx => provider.getDevice(deviceId, ctx), signal);
        if (!raw) {
          await emitAudit({ operation: 'get_status', outcome: 'error', code: 'not_found', member, deviceId });
          return Object.freeze({ ok: false, code: 'not_found', error: 'Device unavailable' });
        }
        device = normalizeNestDevice(raw);
      } catch (err) {
        const mapped = mapProviderError(err);
        await emitAudit({ operation: 'get_status', outcome: 'error', code: mapped.code, member, deviceId });
        return Object.freeze(mapped);
      }
      if (device.provider === PROVIDERS.HOME_ASSISTANT_ALEXA && !alexaBridgeEnabled) {
        await emitAudit({ operation: 'get_status', outcome: 'denied', code: 'bridge_disabled', member, deviceId, room: device.room, provider: device.provider });
        return Object.freeze({ ok: false, code: 'bridge_disabled', error: 'Alexa bridge is disabled' });
      }
      if (!(await isAllowed(member, device, 'read', { traits }))) {
        await emitAudit({ operation: 'get_status', outcome: 'denied', code: 'forbidden', member, deviceId, room: device.room, provider: device.provider });
        return Object.freeze({ ok: false, code: 'forbidden', error: 'Device access denied' });
      }
      if (traits !== undefined) {
        const unsupported = traits.filter(t => !SUPPORTED_TRAIT_SET.has(t) || !device.supportedTraits.includes(t));
        if (unsupported.length) {
          await emitAudit({ operation: 'get_status', outcome: 'denied', code: 'unsupported_trait', member, deviceId, room: device.room, provider: device.provider });
          return Object.freeze({
            ok: false,
            code: 'unsupported_trait',
            unsupportedTraits: Object.freeze(unsupported),
            error: 'Requested trait is not supported by this device'
          });
        }
      }
      const selectedTraits = traits
        ? Object.freeze(Object.fromEntries(traits.map(t => [t, device.traits[t] ?? Object.freeze({})])))
        : device.traits;
      if (!device.online) {
        await emitAudit({ operation: 'get_status', outcome: 'degraded', code: 'device_offline', member, deviceId, room: device.room, provider: device.provider });
        return Object.freeze({
          ok: true,
          status: 'offline',
          online: false,
          stale: true,
          device,
          traits: selectedTraits,
          recovery: offlineRecovery(device)
        });
      }
      await emitAudit({ operation: 'get_status', outcome: 'allowed', code: 'ok', member, deviceId, room: device.room, provider: device.provider });
      return Object.freeze({
        ok: true,
        status: 'online',
        online: true,
        stale: false,
        device,
        traits: selectedTraits
      });
    },

    async executeControl(session, { deviceId, command, params = {}, requestId, approval, signal } = {}) {
      if (!isSafeId(deviceId) || !isSafeId(requestId) || typeof command !== 'string') {
        return Object.freeze({ ok: false, code: 'invalid_request', error: 'Invalid control request' });
      }
      const spec = Object.hasOwn(SUPPORTED_COMMANDS, command) ? SUPPORTED_COMMANDS[command] : null;
      if (!spec) {
        return Object.freeze({ ok: false, code: 'unsupported_command', error: 'Command is not supported' });
      }
      if (spec.provider === PROVIDERS.HOME_ASSISTANT_ALEXA && !alexaBridgeEnabled) {
        return Object.freeze({ ok: false, code: 'bridge_disabled', error: 'Alexa bridge is disabled' });
      }
      const normalizedParams = spec.validate(params);
      if (!normalizedParams) {
        return Object.freeze({ ok: false, code: 'invalid_params', error: 'Invalid command parameters' });
      }
      const member = await resolveMember(session);
      if (!member) {
        await emitAudit({ operation: 'execute_control', outcome: 'denied', code: 'unauthenticated', deviceId, command, requestId, provider: spec.provider });
        return Object.freeze({ ok: false, code: 'unauthenticated', error: 'Authentication required' });
      }
      let device;
      try {
        const raw = await callReadProvider(ctx => provider.getDevice(deviceId, ctx), signal);
        if (!raw) {
          await emitAudit({ operation: 'execute_control', outcome: 'error', code: 'not_found', member, deviceId, command, requestId, provider: spec.provider });
          return Object.freeze({ ok: false, code: 'not_found', error: 'Device unavailable' });
        }
        device = normalizeNestDevice(raw);
      } catch (err) {
        const mapped = mapProviderError(err);
        await emitAudit({ operation: 'execute_control', outcome: 'error', code: mapped.code, member, deviceId, command, requestId, provider: spec.provider });
        return Object.freeze(mapped);
      }
      if (!(await isAllowed(member, device, 'control', { command, trait: spec.requiredTrait }))) {
        await emitAudit({ operation: 'execute_control', outcome: 'denied', code: 'forbidden', member, deviceId, room: device.room, command, requestId, provider: spec.provider });
        return Object.freeze({ ok: false, code: 'forbidden', error: 'Control access denied' });
      }
      if (device.provider !== spec.provider || !device.supportedTraits.includes(spec.requiredTrait)) {
        await emitAudit({ operation: 'execute_control', outcome: 'denied', code: 'unsupported_trait', member, deviceId, room: device.room, command, requestId, provider: spec.provider });
        return Object.freeze({ ok: false, code: 'unsupported_trait', error: 'Device does not support this control trait' });
      }
      let approved = false;
      if (approval !== undefined && approval !== null) {
        try {
          approved = (await verifyApproval({
            member,
            device,
            command,
            params: normalizedParams,
            requestId,
            approval
          })) === true;
        } catch {
          approved = false;
        }
      }
      if (!approved) {
        await emitAudit({ operation: 'execute_control', outcome: 'denied', code: 'approval_required', member, deviceId, room: device.room, command, requestId, provider: spec.provider });
        return Object.freeze({ ok: false, code: 'approval_required', error: 'Explicit approval is required before device control' });
      }

      const fingerprint = JSON.stringify({ memberId: member.id, deviceId, command, params: normalizedParams });
      let existing;
      try {
        existing = await backingStore.getControl(requestId);
      } catch {
        await emitAudit({ operation: 'execute_control', outcome: 'error', code: 'storage_unavailable', member, deviceId, room: device.room, command, requestId, provider: spec.provider });
        return Object.freeze({ ok: false, code: 'storage_unavailable', error: 'Idempotency store unavailable' });
      }
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          await emitAudit({ operation: 'execute_control', outcome: 'denied', code: 'idempotency_conflict', member, deviceId, room: device.room, command, requestId, provider: spec.provider });
          return Object.freeze({ ok: false, code: 'idempotency_conflict', error: 'Request ID already used with different parameters' });
        }
        await emitAudit({ operation: 'execute_control', outcome: existing.result.ok ? 'allowed' : 'error', code: existing.result.code ?? 'ok', member, deviceId, room: device.room, command, requestId, provider: spec.provider, replayed: true });
        return Object.freeze({ ...existing.result, replayed: true });
      }

      const active = inFlightControls.get(requestId);
      if (active) {
        if (active.fingerprint !== fingerprint) {
          await emitAudit({ operation: 'execute_control', outcome: 'denied', code: 'idempotency_conflict', member, deviceId, room: device.room, command, requestId, provider: spec.provider });
          return Object.freeze({ ok: false, code: 'idempotency_conflict', error: 'Request ID already in progress with different parameters' });
        }
        const shared = await active.promise;
        await emitAudit({ operation: 'execute_control', outcome: shared.ok ? 'allowed' : 'error', code: shared.code ?? 'ok', member, deviceId, room: device.room, command, requestId, provider: spec.provider, replayed: true });
        return Object.freeze({ ...shared, replayed: true });
      }

      if (!device.online) {
        await emitAudit({ operation: 'execute_control', outcome: 'error', code: 'device_offline', member, deviceId, room: device.room, command, requestId, provider: spec.provider });
        return Object.freeze({
          ok: false,
          code: 'device_offline',
          retryable: true,
          error: 'Device is offline; command was not sent',
          recovery: offlineRecovery(device)
        });
      }

      const run = (async () => {
        try {
          await callMutatingProvider(
            ctx =>
              provider.executeCommand(
                {
                  provider: spec.provider,
                  deviceId,
                  command,
                  sdmCommand: spec.sdmCommand,
                  params: normalizedParams,
                  requestId
                },
                ctx
              ),
            signal
          );
          const result = Object.freeze({
            ok: true,
            status: 'executed',
            provider: spec.provider,
            deviceId,
            room: device.room,
            command,
            requestId,
            executedAt: now(),
            replayed: false
          });
          try {
            await backingStore.setControl(requestId, { fingerprint, result });
          } catch {
            // Provider succeeded; do not repeat mutation if receipt persistence fails.
          }
          await emitAudit({ operation: 'execute_control', outcome: 'allowed', code: 'ok', member, deviceId, room: device.room, command, requestId, provider: spec.provider });
          return result;
        } catch (err) {
          if (err?.preDispatch === true && err?.code === 'cancelled') {
            await emitAudit({ operation: 'execute_control', outcome: 'error', code: 'cancelled', member, deviceId, room: device.room, command, requestId, provider: spec.provider });
            return Object.freeze({ ok: false, code: 'cancelled', error: 'Request cancelled before dispatch' });
          }
          if (err?.executed === false) {
            const code = err?.code === 'device_offline' ? 'device_offline' : 'provider_rejected';
            await emitAudit({ operation: 'execute_control', outcome: 'error', code, member, deviceId, room: device.room, command, requestId, provider: spec.provider });
            return Object.freeze({
              ok: false,
              code,
              retryable: code === 'device_offline',
              error: code === 'device_offline' ? 'Device went offline before execution' : 'Provider rejected command',
              ...(code === 'device_offline' ? { recovery: offlineRecovery(device) } : {})
            });
          }
          // Uncertain outcome: never auto-retry a mutating command after dispatch.
          const uncertain = Object.freeze({
            ok: false,
            code: 'uncertain_outcome',
            retryable: false,
            error: 'Control outcome is uncertain; check device status before retrying with a new request ID',
            recovery: uncertainRecovery()
          });
          try {
            await backingStore.setControl(requestId, { fingerprint, result: uncertain });
          } catch {
            // Best-effort uncertain receipt persistence.
          }
          await emitAudit({ operation: 'execute_control', outcome: 'error', code: 'uncertain_outcome', member, deviceId, room: device.room, command, requestId, provider: spec.provider });
          return uncertain;
        } finally {
          inFlightControls.delete(requestId);
        }
      })();

      inFlightControls.set(requestId, { fingerprint, promise: run });
      return run;
    },

    async requestCameraMedia(session, { deviceId, mediaKind, purpose = 'member_view', requestId, consent, signal } = {}) {
      const requiredTrait = Object.hasOwn(MEDIA_KINDS, mediaKind) ? MEDIA_KINDS[mediaKind] : null;
      if (!isSafeId(deviceId) || !isSafeId(requestId) || !requiredTrait || (purpose !== 'member_view' && purpose !== 'ai_analysis')) {
        return Object.freeze({ ok: false, code: 'invalid_request', error: 'Invalid camera media request' });
      }
      const member = await resolveMember(session);
      if (!member) {
        await emitAudit({ operation: 'camera_media', outcome: 'denied', code: 'unauthenticated', deviceId, requestId });
        return Object.freeze({ ok: false, code: 'unauthenticated', error: 'Authentication required' });
      }
      let device;
      try {
        const raw = await callReadProvider(ctx => provider.getDevice(deviceId, ctx), signal);
        if (!raw) {
          await emitAudit({ operation: 'camera_media', outcome: 'error', code: 'not_found', member, deviceId, requestId });
          return Object.freeze({ ok: false, code: 'not_found', error: 'Device unavailable' });
        }
        device = normalizeNestDevice(raw);
      } catch (err) {
        const mapped = mapProviderError(err);
        await emitAudit({ operation: 'camera_media', outcome: 'error', code: mapped.code, member, deviceId, requestId });
        return Object.freeze(mapped);
      }
      if (!(await isAllowed(member, device, 'media_read', { trait: requiredTrait, mediaKind, purpose }))) {
        await emitAudit({ operation: 'camera_media', outcome: 'denied', code: 'forbidden', member, deviceId, room: device.room, requestId, provider: device.provider });
        return Object.freeze({ ok: false, code: 'forbidden', error: 'Camera media access denied' });
      }
      if (!device.supportedTraits.includes(requiredTrait)) {
        await emitAudit({ operation: 'camera_media', outcome: 'denied', code: 'unsupported_trait', member, deviceId, room: device.room, requestId, provider: device.provider });
        return Object.freeze({ ok: false, code: 'unsupported_trait', error: 'Device does not support requested camera media trait' });
      }

      // AI actors cannot downgrade purpose to bypass per-use consent.
      const aiAccess = member.isAi === true || purpose === 'ai_analysis';
      if (aiAccess) {
        const currentTime = now();
        const validShape =
          isObject(consent) &&
          isSafeId(consent.consentId) &&
          consent.deviceId === deviceId &&
          consent.mediaKind === mediaKind &&
          consent.purpose === 'ai_analysis' &&
          Number.isSafeInteger(consent.expiresAt) &&
          consent.expiresAt > currentTime;
        let verified = false;
        if (validShape && typeof verifyMediaConsent === 'function') {
          try {
            verified = (await verifyMediaConsent({
              member,
              device,
              mediaKind,
              purpose: 'ai_analysis',
              requestId,
              consent
            })) === true;
          } catch {
            verified = false;
          }
        }
        if (!verified) {
          await emitAudit({ operation: 'camera_media', outcome: 'denied', code: 'media_consent_required', member, deviceId, room: device.room, requestId, provider: device.provider });
          return Object.freeze({ ok: false, code: 'media_consent_required', error: 'Explicit per-use consent is required for AI access to camera media' });
        }
      }

      if (!device.online) {
        await emitAudit({ operation: 'camera_media', outcome: 'error', code: 'device_offline', member, deviceId, room: device.room, requestId, provider: device.provider });
        return Object.freeze({
          ok: false,
          code: 'device_offline',
          retryable: true,
          error: 'Camera is offline',
          recovery: offlineRecovery(device)
        });
      }
      if (typeof provider.getMedia !== 'function') {
        await emitAudit({ operation: 'camera_media', outcome: 'error', code: 'unsupported_trait', member, deviceId, room: device.room, requestId, provider: device.provider });
        return Object.freeze({ ok: false, code: 'unsupported_trait', error: 'Media retrieval is not enabled on this provider' });
      }
      if (aiAccess) {
        let consumed;
        try {
          consumed = (await backingStore.consumeConsent(consent.consentId)) === true;
        } catch {
          await emitAudit({ operation: 'camera_media', outcome: 'error', code: 'storage_unavailable', member, deviceId, room: device.room, requestId, provider: device.provider });
          return Object.freeze({ ok: false, code: 'storage_unavailable', error: 'Consent store unavailable' });
        }
        if (!consumed) {
          await emitAudit({ operation: 'camera_media', outcome: 'denied', code: 'media_consent_required', member, deviceId, room: device.room, requestId, provider: device.provider });
          return Object.freeze({ ok: false, code: 'media_consent_required', error: 'Per-use camera media consent has already been used' });
        }
      }
      try {
        const media = await runWithTimeout(
          ctx => provider.getMedia({ deviceId, mediaKind, requestId }, ctx),
          signal
        );
        if (!isObject(media) || !isSafeId(media.handleId)) throw Error('Invalid media handle');
        await emitAudit({ operation: 'camera_media', outcome: 'allowed', code: 'ok', member, deviceId, room: device.room, requestId, provider: device.provider });
        return Object.freeze({
          ok: true,
          deviceId,
          mediaKind,
          purpose: aiAccess ? 'ai_analysis' : 'member_view',
          private: true,
          noCache: true,
          handleId: media.handleId,
          expiresAt: Number.isSafeInteger(media.expiresAt) ? media.expiresAt : null
        });
      } catch (err) {
        const mapped = mapProviderError(err);
        await emitAudit({ operation: 'camera_media', outcome: 'error', code: mapped.code, member, deviceId, room: device.room, requestId, provider: device.provider });
        return Object.freeze(mapped);
      }
    },

    async ingestEvent(event) {
      if (!isObject(event) || !isSafeId(event.eventId) || !isSafeId(event.deviceId) || typeof event.trait !== 'string') {
        return Object.freeze({ ok: false, code: 'invalid_event', error: 'Invalid event payload' });
      }
      const normalizedTrait = NEST_SDM_TRAIT_MAP[event.trait] || (SUPPORTED_TRAIT_SET.has(event.trait) ? event.trait : null);
      if (!normalizedTrait) {
        await emitAudit({ operation: 'ingest_event', outcome: 'denied', code: 'unsupported_trait', deviceId: event.deviceId, requestId: event.eventId });
        return Object.freeze({ ok: false, code: 'unsupported_trait', error: 'Event trait is not supported' });
      }
      const ts = parseTimestamp(event.timestamp);
      const currentTime = now();
      if (ts === null || ts < currentTime - maxEventAgeMs || ts > currentTime + maxFutureSkewMs) {
        await emitAudit({ operation: 'ingest_event', outcome: 'denied', code: 'stale_event', deviceId: event.deviceId, requestId: event.eventId });
        return Object.freeze({ ok: false, code: 'stale_event', error: 'Event timestamp is stale or out of range' });
      }
      const watermarkKey = `${event.deviceId}:${normalizedTrait}`;
      try {
        if ((await backingStore.hasEvent(event.eventId)) === true) {
          await emitAudit({ operation: 'ingest_event', outcome: 'ignored', code: 'duplicate_event', deviceId: event.deviceId, requestId: event.eventId, replayed: true });
          return Object.freeze({ ok: false, code: 'duplicate_event', error: 'Duplicate event ignored' });
        }
        const lastTs = await backingStore.getWatermark(watermarkKey);
        if (lastTs !== null && ts <= lastTs) {
          await emitAudit({ operation: 'ingest_event', outcome: 'denied', code: 'stale_event', deviceId: event.deviceId, requestId: event.eventId });
          return Object.freeze({ ok: false, code: 'stale_event', error: 'Out-of-order stale event rejected' });
        }
        await backingStore.recordEvent(event.eventId, watermarkKey, ts);
      } catch {
        await emitAudit({ operation: 'ingest_event', outcome: 'error', code: 'storage_unavailable', deviceId: event.deviceId, requestId: event.eventId });
        return Object.freeze({ ok: false, code: 'storage_unavailable', error: 'Event store unavailable' });
      }

      const isCameraEvent =
        CAMERA_MEDIA_TRAITS.has(normalizedTrait) ||
        normalizedTrait.startsWith('camera_') ||
        normalizedTrait === 'doorbell_chime';
      const sanitized = Object.freeze({
        eventId: event.eventId,
        deviceId: event.deviceId,
        trait: normalizedTrait,
        timestamp: ts,
        hasMedia: isCameraEvent,
        mediaExposed: false,
        data: sanitizeEventPayload(event.data)
      });
      await emitAudit({ operation: 'ingest_event', outcome: 'allowed', code: 'ok', deviceId: event.deviceId, requestId: event.eventId });
      return Object.freeze({ ok: true, accepted: true, event: sanitized });
    }
  });
}
