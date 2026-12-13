// Unmounted, default-off Home Hub Nest / Google Home and optional Alexa bridge
// adapter. Host callers must supply verified authentication, default-deny
// per-member/device authorization, explicit control approval, per-use AI camera
// media consent, and verified event ingestion. No live OAuth, Device Access
// registration, payment, public endpoint, or production route is created here.

export const PROVIDERS = Object.freeze({
  NEST_SDM: 'nest-sdm',
  HOME_ASSISTANT_ALEXA: 'home-assistant-alexa'
});

export const NEST_SDM_TRAIT_MAP = Object.freeze(
  Object.assign(Object.create(null), {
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
  })
);

export const SUPPORTED_TRAITS = Object.freeze([
  ...new Set([
    ...Object.values(NEST_SDM_TRAIT_MAP),
    'alexa_routine',
    'alexa_announcement'
  ])
]);

const SUPPORTED_TRAIT_SET = new Set(SUPPORTED_TRAITS);
const CAMERA_MEDIA_TRAITS = new Set(['camera_live_stream', 'camera_event_image']);
const CAMERA_EVENT_TRAITS = new Set([
  'camera_motion',
  'camera_person',
  'camera_sound',
  'doorbell_chime',
  'camera_live_stream',
  'camera_event_image'
]);
const ROLES = new Set(['owner', 'parent', 'child']);
const ROOMS = new Set(['family', 'parents', 'private', 'exterior']);
const CHILD_ROOMS = new Set(['family', 'exterior']);
const MEDIA_KINDS = Object.freeze({
  snapshot: 'camera_event_image',
  clip_metadata: 'camera_event_image',
  live_stream: 'camera_live_stream'
});
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const UNSAFE_URI_OR_SECRET = /:\/\/|\b(?:data|blob|javascript|rtsp|rtsps|http|https|ws|wss|file|ftp):|\b(?:token|secret|password|credential|auth|cookie|api[_-]?key|sig(?:nature)?)\s*[:=]|\bBearer\s+/i;
const THERMOSTAT_MODES = new Set(['HEAT', 'COOL', 'HEATCOOL', 'OFF']);
const SETPOINT_REQUIRED_MODE = Object.freeze({
  'thermostat.set_heat': 'HEAT',
  'thermostat.set_cool': 'COOL',
  'thermostat.set_range': 'HEATCOOL'
});
const ECO_MODES = new Set(['OFF', 'MANUAL_ECO']);
const HVAC_STATUSES = new Set(['HEATING', 'COOLING', 'OFF']);
const FAN_MODES = new Set(['ON', 'OFF']);
const ALEXA_ROUTINE_STATUSES = new Set(['triggered', 'completed', 'failed']);
const ALEXA_ANNOUNCEMENT_STATUSES = new Set(['sent', 'failed']);

function resolveTrait(name) {
  if (typeof name !== 'string') return null;
  if (Object.hasOwn(NEST_SDM_TRAIT_MAP, name)) return NEST_SDM_TRAIT_MAP[name];
  return SUPPORTED_TRAIT_SET.has(name) ? name : null;
}

function isSafeEventLabel(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 80 &&
    !CONTROL_CHARS.test(trimmed) &&
    !UNSAFE_URI_OR_SECRET.test(trimmed)
  );
}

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
    return Object.freeze(isSafeEventLabel(rawValue.customName) ? { customName: rawValue.customName.trim() } : {});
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
    if (typeof rawValue.timerTimeout === 'string' && ISO_TIMESTAMP.test(rawValue.timerTimeout)) {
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
  let provider;
  if (raw.provider === undefined || raw.provider === PROVIDERS.NEST_SDM) {
    provider = PROVIDERS.NEST_SDM;
  } else if (raw.provider === PROVIDERS.HOME_ASSISTANT_ALEXA) {
    provider = PROVIDERS.HOME_ASSISTANT_ALEXA;
  } else {
    throw Error('Invalid device record');
  }
  const traits = {};
  const supported = new Set();
  if (isObject(raw.traits)) {
    for (const [key, value] of Object.entries(raw.traits)) {
      const normalized = resolveTrait(key);
      if (!normalized) continue;
      supported.add(normalized);
      traits[normalized] = sanitizeTrait(normalized, value);
    }
  }
  if (Array.isArray(raw.supportedTraits)) {
    for (const key of raw.supportedTraits) {
      const normalized = resolveTrait(key);
      if (normalized) supported.add(normalized);
    }
  }
  const connectivity = traits.connectivity?.status;
  const online = (raw.online === undefined || raw.online === true) &&
    (connectivity === 'ONLINE' || (connectivity === undefined && raw.online === true));
  const model = isSafeEventLabel(raw.model) ? raw.model.trim() : 'unknown';
  const category = isSafeEventLabel(raw.category) && raw.category.trim().length <= 40
    ? raw.category.trim()
    : 'unknown';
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

function createBoundedStore(limit = 500, { now = () => Date.now() } = {}) {
  const controls = new Map();
  const consents = new Map();
  const events = new Map();
  const watermarks = new Map();
  return {
    claimControl: (id, fingerprint) => {
      const existing = controls.get(id);
      if (existing) {
        if (existing.fingerprint !== fingerprint) return { status: 'conflict' };
        if (existing.status === 'completed') {
          return { status: 'completed', fingerprint: existing.fingerprint, result: existing.result };
        }
        return { status: 'in_progress', fingerprint: existing.fingerprint };
      }
      if (controls.size >= limit) return { status: 'capacity_exhausted' };
      controls.set(id, { status: 'in_progress', fingerprint });
      return { status: 'claimed' };
    },
    setControl: (id, entry) => {
      if (!controls.has(id) && controls.size >= limit) {
        throw Object.assign(Error('Control store capacity exhausted'), { code: 'capacity_exhausted' });
      }
      controls.set(id, { status: 'completed', fingerprint: entry.fingerprint, result: entry.result });
    },
    releaseControl: (id, fingerprint) => {
      const existing = controls.get(id);
      if (existing && existing.status === 'in_progress' && (fingerprint === undefined || existing.fingerprint === fingerprint)) {
        controls.delete(id);
      }
    },
    consumeConsent: (id, expiresAt, currentTime = now()) => {
      for (const [consentId, consentExpiresAt] of consents) {
        if (consentExpiresAt <= currentTime) consents.delete(consentId);
      }
      if (consents.has(id)) return false;
      if (consents.size >= limit) {
        throw Object.assign(Error('Consent store capacity exhausted'), { code: 'capacity_exhausted' });
      }
      consents.set(id, Number.isSafeInteger(expiresAt) ? expiresAt : Infinity);
      return true;
    },
    acceptEvent: ({ eventId, watermarkKey, timestamp, minTimestamp }) => {
      for (const [id, recordedAt] of events) {
        if (recordedAt < minTimestamp) events.delete(id);
      }
      if (events.has(eventId)) return { status: 'duplicate' };
      const lastTs = watermarks.get(watermarkKey) ?? null;
      if (lastTs !== null && timestamp <= lastTs) return { status: 'stale' };
      if (events.size >= limit || (!watermarks.has(watermarkKey) && watermarks.size >= limit)) {
        return { status: 'capacity_exhausted' };
      }
      events.set(eventId, timestamp);
      watermarks.set(watermarkKey, timestamp);
      return { status: 'accepted' };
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

function sanitizeEventPayload(trait, payload) {
  if (!isObject(payload)) return Object.freeze({});
  const safe = {};
  if (trait === 'connectivity') {
    if (payload.status === 'ONLINE' || payload.status === 'OFFLINE') safe.status = payload.status;
  } else if (trait === 'temperature') {
    if (isFiniteNumber(payload.ambientTemperatureCelsius)) {
      safe.ambientTemperatureCelsius = payload.ambientTemperatureCelsius;
    }
  } else if (trait === 'humidity') {
    if (isFiniteNumber(payload.ambientHumidityPercent)) {
      safe.ambientHumidityPercent = payload.ambientHumidityPercent;
    }
  } else if (trait === 'thermostat_mode') {
    if (THERMOSTAT_MODES.has(payload.mode)) safe.mode = payload.mode;
  } else if (trait === 'thermostat_hvac') {
    if (HVAC_STATUSES.has(payload.status)) safe.status = payload.status;
  } else if (trait === 'thermostat_eco') {
    if (ECO_MODES.has(payload.mode)) safe.mode = payload.mode;
    if (isFiniteNumber(payload.heatCelsius)) safe.heatCelsius = payload.heatCelsius;
    if (isFiniteNumber(payload.coolCelsius)) safe.coolCelsius = payload.coolCelsius;
  } else if (trait === 'thermostat_setpoint') {
    if (isFiniteNumber(payload.heatCelsius)) safe.heatCelsius = payload.heatCelsius;
    if (isFiniteNumber(payload.coolCelsius)) safe.coolCelsius = payload.coolCelsius;
  } else if (trait === 'fan') {
    if (FAN_MODES.has(payload.timerMode)) safe.timerMode = payload.timerMode;
    if (typeof payload.timerTimeout === 'string' && ISO_TIMESTAMP.test(payload.timerTimeout)) {
      safe.timerTimeout = payload.timerTimeout;
    }
  } else if (trait === 'info') {
    if (isSafeEventLabel(payload.customName)) safe.customName = payload.customName.trim();
  } else if (CAMERA_EVENT_TRAITS.has(trait)) {
    if (isSafeId(payload.eventSessionId)) safe.eventSessionId = payload.eventSessionId;
    if (inRange(payload.confidence, 0, 1)) safe.confidence = payload.confidence;
    if (typeof payload.active === 'boolean') safe.active = payload.active;
  } else if (trait === 'alexa_routine') {
    if (isSafeId(payload.routineId)) safe.routineId = payload.routineId;
    if (ALEXA_ROUTINE_STATUSES.has(payload.status)) safe.status = payload.status;
  } else if (trait === 'alexa_announcement') {
    if (ALEXA_ANNOUNCEMENT_STATUSES.has(payload.status)) safe.status = payload.status;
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

  const backingStore = store ?? createBoundedStore(500, { now });
  if (
    !isObject(backingStore) ||
    typeof backingStore.claimControl !== 'function' ||
    typeof backingStore.setControl !== 'function' ||
    typeof backingStore.releaseControl !== 'function' ||
    typeof backingStore.consumeConsent !== 'function' ||
    typeof backingStore.acceptEvent !== 'function'
  ) {
    throw Error('Invalid Home Hub Nest configuration');
  }

  const inFlightControls = new Map();
  const localControlReceipts = new Map();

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
    let onParentAbort;
    let timer;
    let dispatched = false;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(Object.assign(Error('Provider timeout'), { code: 'timeout' }));
      }, timeoutMs);
    });
    const providerPromise = Promise.resolve().then(() => {
      if (signal?.aborted || controller.signal.aborted) {
        throw Object.assign(Error('Cancelled'), { code: 'cancelled', preDispatch: true });
      }
      dispatched = true;
      return fn({ signal: controller.signal });
    });
    providerPromise.catch(() => {});
    const racers = [providerPromise, timeoutPromise];
    if (signal) {
      racers.push(
        new Promise((_, reject) => {
          onParentAbort = () => {
            controller.abort();
            reject(
              Object.assign(Error('Cancelled'), {
                code: 'cancelled',
                ...(!dispatched ? { preDispatch: true } : {})
              })
            );
          };
          signal.addEventListener('abort', onParentAbort, { once: true });
        })
      );
    }
    try {
      return await Promise.race(racers);
    } catch (err) {
      if (timedOut) throw Object.assign(Error('Provider timeout'), { code: 'timeout' });
      if (signal?.aborted) {
        throw Object.assign(Error('Cancelled'), {
          code: 'cancelled',
          ...(!dispatched ? { preDispatch: true } : {})
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (onParentAbort) signal.removeEventListener('abort', onParentAbort);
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

  async function callMutatingProvider(fn, signal, beforeDispatch) {
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        await beforeDispatch();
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

  let eventAcceptChain = Promise.resolve();
  function runAtomicEventAccept(args) {
    const next = eventAcceptChain.then(() => backingStore.acceptEvent(args));
    eventAcceptChain = next.catch(() => {});
    return next;
  }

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
      const requestedTraits = traits === undefined ? undefined : Object.freeze([...traits]);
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
        if (device.id !== deviceId) throw Error('Device ID mismatch');
      } catch (err) {
        const mapped = mapProviderError(err);
        await emitAudit({ operation: 'get_status', outcome: 'error', code: mapped.code, member, deviceId });
        return Object.freeze(mapped);
      }
      if (device.provider === PROVIDERS.HOME_ASSISTANT_ALEXA && !alexaBridgeEnabled) {
        await emitAudit({ operation: 'get_status', outcome: 'denied', code: 'bridge_disabled', member, deviceId, room: device.room, provider: device.provider });
        return Object.freeze({ ok: false, code: 'bridge_disabled', error: 'Alexa bridge is disabled' });
      }
      if (!(await isAllowed(member, device, 'read', { traits: requestedTraits }))) {
        await emitAudit({ operation: 'get_status', outcome: 'denied', code: 'forbidden', member, deviceId, room: device.room, provider: device.provider });
        return Object.freeze({ ok: false, code: 'forbidden', error: 'Device access denied' });
      }
      if (requestedTraits !== undefined) {
        const unsupported = requestedTraits.filter(t => !SUPPORTED_TRAIT_SET.has(t) || !device.supportedTraits.includes(t));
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
      const selectedTraits = requestedTraits
        ? Object.freeze(Object.fromEntries(requestedTraits.map(t => [t, device.traits[t] ?? Object.freeze({})])))
        : device.traits;
      const responseDevice = requestedTraits
        ? Object.freeze({ ...device, traits: selectedTraits })
        : device;
      if (!device.online) {
        await emitAudit({ operation: 'get_status', outcome: 'degraded', code: 'device_offline', member, deviceId, room: device.room, provider: device.provider });
        return Object.freeze({
          ok: true,
          status: 'offline',
          online: false,
          stale: true,
          device: responseDevice,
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
        device: responseDevice,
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
        if (device.id !== deviceId) throw Error('Device ID mismatch');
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
      if (command === 'thermostat.set_mode') {
        const availableModes = device.traits.thermostat_mode?.availableModes;
        if (!Array.isArray(availableModes) || !availableModes.includes(normalizedParams.mode)) {
          await emitAudit({ operation: 'execute_control', outcome: 'denied', code: 'unsupported_trait', member, deviceId, room: device.room, command, requestId, provider: spec.provider });
          return Object.freeze({ ok: false, code: 'unsupported_trait', error: 'Device does not support the requested thermostat mode' });
        }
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
      const auditBase = { operation: 'execute_control', member, deviceId, room: device.room, command, requestId, provider: spec.provider };
      const isPreDispatchFailure = res =>
        res?.ok === false &&
        ['cancelled', 'device_offline', 'provider_rejected', 'unauthenticated', 'forbidden', 'approval_required'].includes(res.code);

      const resolveLocalControl = ({ newlyClaimed = false } = {}) => {
        const localExisting = localControlReceipts.get(requestId);
        if (localExisting) {
          if (localExisting.fingerprint !== fingerprint) {
            return emitAudit({ ...auditBase, outcome: 'denied', code: 'idempotency_conflict' }).then(() =>
              Object.freeze({ ok: false, code: 'idempotency_conflict', error: 'Request ID already used with different parameters' })
            );
          }
          return emitAudit({ ...auditBase, outcome: localExisting.result.ok ? 'allowed' : 'error', code: localExisting.result.code ?? 'ok', replayed: true }).then(() =>
            Object.freeze({ ...localExisting.result, replayed: true })
          );
        }
        const active = inFlightControls.get(requestId);
        if (active) {
          if (active.fingerprint !== fingerprint) {
            return (async () => {
              if (newlyClaimed) {
                const shared = await active.promise;
                if (isPreDispatchFailure(shared)) {
                  try {
                    await backingStore.releaseControl(requestId, fingerprint);
                  } catch {
                    // Fail closed by leaving the claim intact if release fails.
                  }
                }
              }
              await emitAudit({ ...auditBase, outcome: 'denied', code: 'idempotency_conflict' });
              return Object.freeze({ ok: false, code: 'idempotency_conflict', error: 'Request ID already in progress with different parameters' });
            })();
          }
          return active.promise.then(async shared => {
            if (newlyClaimed && isPreDispatchFailure(shared)) {
              try {
                await backingStore.releaseControl(requestId, fingerprint);
              } catch {
                // Fail closed by leaving the claim intact if release fails.
              }
            }
            await emitAudit({ ...auditBase, outcome: shared.ok ? 'allowed' : 'error', code: shared.code ?? 'ok', replayed: true });
            return Object.freeze({ ...shared, replayed: true });
          });
        }
        return null;
      };

      const earlyLocal = resolveLocalControl();
      if (earlyLocal) return earlyLocal;

      let claim;
      try {
        claim = await backingStore.claimControl(requestId, fingerprint);
      } catch {
        await emitAudit({ ...auditBase, outcome: 'error', code: 'storage_unavailable' });
        return Object.freeze({ ok: false, code: 'storage_unavailable', error: 'Idempotency store unavailable' });
      }

      const postClaimLocal = resolveLocalControl({ newlyClaimed: claim?.status === 'claimed' });
      if (postClaimLocal) return postClaimLocal;

      if (!isObject(claim)) {
        await emitAudit({ ...auditBase, outcome: 'error', code: 'storage_unavailable' });
        return Object.freeze({ ok: false, code: 'storage_unavailable', error: 'Idempotency store unavailable' });
      }
      if (claim.status === 'conflict') {
        await emitAudit({ ...auditBase, outcome: 'denied', code: 'idempotency_conflict' });
        return Object.freeze({ ok: false, code: 'idempotency_conflict', error: 'Request ID already used with different parameters' });
      }
      if (claim.status === 'completed' && isObject(claim.result)) {
        await emitAudit({ ...auditBase, outcome: claim.result.ok ? 'allowed' : 'error', code: claim.result.code ?? 'ok', replayed: true });
        return Object.freeze({ ...claim.result, replayed: true });
      }
      if (claim.status === 'in_progress') {
        await emitAudit({ ...auditBase, outcome: 'error', code: 'in_progress' });
        return Object.freeze({ ok: false, code: 'in_progress', retryable: true, error: 'Control request is already in progress' });
      }
      if (claim.status !== 'claimed') {
        await emitAudit({ ...auditBase, outcome: 'error', code: 'storage_unavailable' });
        return Object.freeze({ ok: false, code: 'storage_unavailable', error: 'Idempotency store unavailable' });
      }

      if (Object.hasOwn(SETPOINT_REQUIRED_MODE, command)) {
        const ecoMode = device.traits.thermostat_eco?.mode;
        const currentMode = device.traits.thermostat_mode?.mode;
        if (ecoMode === 'MANUAL_ECO' || currentMode !== SETPOINT_REQUIRED_MODE[command]) {
          try {
            await backingStore.releaseControl(requestId, fingerprint);
          } catch {
            // Fail closed by leaving the claim intact if release fails.
          }
          await emitAudit({ ...auditBase, outcome: 'denied', code: 'unsupported_trait' });
          return Object.freeze({ ok: false, code: 'unsupported_trait', error: 'Thermostat mode or Eco state does not allow this setpoint command' });
        }
      }

      if (!device.online) {
        try {
          await backingStore.releaseControl(requestId, fingerprint);
        } catch {
          // Fail closed by leaving the claim intact if release fails.
        }
        await emitAudit({ ...auditBase, outcome: 'error', code: 'device_offline' });
        return Object.freeze({
          ok: false,
          code: 'device_offline',
          retryable: true,
          error: 'Device is offline; command was not sent',
          recovery: offlineRecovery(device)
        });
      }

      async function revalidateControlAccess() {
        const requireMemberAndPolicy = async () => {
          const current = await resolveMember(session);
          if (!current || current.id !== member.id || current.role !== member.role || current.isAi !== member.isAi) {
            throw Object.assign(Error('Control identity changed'), { code: 'unauthenticated', preDispatch: true });
          }
          if (!(await isAllowed(current, device, 'control', { command, trait: spec.requiredTrait }))) {
            throw Object.assign(Error('Control access denied'), { code: 'forbidden', preDispatch: true });
          }
        };
        await requireMemberAndPolicy();
        let stillApproved = false;
        try {
          stillApproved = (await verifyApproval({
            member, device, command, params: normalizedParams, requestId, approval
          })) === true;
        } catch {
          stillApproved = false;
        }
        if (!stillApproved) {
          throw Object.assign(Error('Control approval revoked'), { code: 'approval_required', preDispatch: true });
        }
        // Approval checks may wait; do not retain membership or policy across that wait.
        await requireMemberAndPolicy();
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
            signal,
            revalidateControlAccess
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
            // Retain a local receipt so retries cannot repeat the mutation if persistence fails.
            localControlReceipts.set(requestId, { fingerprint, result });
          }
          await emitAudit({ ...auditBase, outcome: 'allowed', code: 'ok' });
          return result;
        } catch (err) {
          if (err?.preDispatch === true && ['unauthenticated', 'forbidden', 'approval_required'].includes(err.code)) {
            try {
              await backingStore.releaseControl(requestId, fingerprint);
            } catch {
              // Keep the claim if storage fails; a later call must not redispatch.
            }
            await emitAudit({ ...auditBase, outcome: 'denied', code: err.code });
            return Object.freeze({ ok: false, code: err.code, error: 'Control authorization or approval is no longer valid' });
          }
          if (err?.preDispatch === true && err?.code === 'cancelled') {
            try {
              await backingStore.releaseControl(requestId, fingerprint);
            } catch {
              // Fail closed by leaving the claim intact if release fails.
            }
            await emitAudit({ ...auditBase, outcome: 'error', code: 'cancelled' });
            return Object.freeze({ ok: false, code: 'cancelled', error: 'Request cancelled before dispatch' });
          }
          if (err?.executed === false) {
            try {
              await backingStore.releaseControl(requestId, fingerprint);
            } catch {
              // Fail closed by leaving the claim intact if release fails.
            }
            const code = err?.code === 'device_offline' ? 'device_offline' : 'provider_rejected';
            await emitAudit({ ...auditBase, outcome: 'error', code });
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
            // Retain a local tombstone so retries cannot redispatch after uncertain persistence failure.
            localControlReceipts.set(requestId, { fingerprint, result: uncertain });
          }
          await emitAudit({ ...auditBase, outcome: 'error', code: 'uncertain_outcome' });
          return uncertain;
        } finally {
          inFlightControls.delete(requestId);
        }
      })();

      inFlightControls.set(requestId, { fingerprint, promise: run });
      return run;
    },

    async requestCameraMedia(session, { deviceId, mediaKind, purpose = 'member_view', requestId, consent, signal } = {}) {
      const consentSnapshot = isObject(consent) ? Object.freeze({ ...consent }) : null;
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
        if (device.id !== deviceId) throw Error('Device ID mismatch');
      } catch (err) {
        const mapped = mapProviderError(err);
        await emitAudit({ operation: 'camera_media', outcome: 'error', code: mapped.code, member, deviceId, requestId });
        return Object.freeze(mapped);
      }
      if (device.provider === PROVIDERS.HOME_ASSISTANT_ALEXA && !alexaBridgeEnabled) {
        await emitAudit({ operation: 'camera_media', outcome: 'denied', code: 'bridge_disabled', member, deviceId, room: device.room, requestId, provider: device.provider });
        return Object.freeze({ ok: false, code: 'bridge_disabled', error: 'Alexa bridge is disabled' });
      }
      // AI actors cannot downgrade purpose to bypass authorization or per-use consent.
      const aiAccess = member.isAi === true || purpose === 'ai_analysis';
      const effectivePurpose = aiAccess ? 'ai_analysis' : 'member_view';
      if (!(await isAllowed(member, device, 'media_read', { trait: requiredTrait, mediaKind, purpose: effectivePurpose }))) {
        await emitAudit({ operation: 'camera_media', outcome: 'denied', code: 'forbidden', member, deviceId, room: device.room, requestId, provider: device.provider });
        return Object.freeze({ ok: false, code: 'forbidden', error: 'Camera media access denied' });
      }
      if (!device.supportedTraits.includes(requiredTrait)) {
        await emitAudit({ operation: 'camera_media', outcome: 'denied', code: 'unsupported_trait', member, deviceId, room: device.room, requestId, provider: device.provider });
        return Object.freeze({ ok: false, code: 'unsupported_trait', error: 'Device does not support requested camera media trait' });
      }

      if (aiAccess) {
        const currentTime = now();
        const validShape =
          consentSnapshot !== null &&
          isSafeId(consentSnapshot.consentId) &&
          consentSnapshot.deviceId === deviceId &&
          consentSnapshot.mediaKind === mediaKind &&
          consentSnapshot.purpose === 'ai_analysis' &&
          Number.isSafeInteger(consentSnapshot.expiresAt) &&
          consentSnapshot.expiresAt > currentTime;
        let verified = false;
        if (validShape && typeof verifyMediaConsent === 'function') {
          try {
            verified = (await verifyMediaConsent({
              member,
              device,
              mediaKind,
              purpose: 'ai_analysis',
              requestId,
              consent: consentSnapshot
            })) === true;
          } catch {
            verified = false;
          }
        }
        if (!verified || consentSnapshot.expiresAt <= now()) {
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
          consumed = (await backingStore.consumeConsent(consentSnapshot.consentId, consentSnapshot.expiresAt, now())) === true;
        } catch {
          await emitAudit({ operation: 'camera_media', outcome: 'error', code: 'storage_unavailable', member, deviceId, room: device.room, requestId, provider: device.provider });
          return Object.freeze({ ok: false, code: 'storage_unavailable', error: 'Consent store unavailable' });
        }
        if (!consumed) {
          await emitAudit({ operation: 'camera_media', outcome: 'denied', code: 'media_consent_required', member, deviceId, room: device.room, requestId, provider: device.provider });
          return Object.freeze({ ok: false, code: 'media_consent_required', error: 'Per-use camera media consent has already been used' });
        }
        if (consentSnapshot.expiresAt <= now()) {
          await emitAudit({ operation: 'camera_media', outcome: 'denied', code: 'media_consent_required', member, deviceId, room: device.room, requestId, provider: device.provider });
          return Object.freeze({ ok: false, code: 'media_consent_required', error: 'Per-use camera media consent has expired' });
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
      const eventId = event.eventId;
      const deviceId = event.deviceId;
      const normalizedTrait = resolveTrait(event.trait);
      if (!normalizedTrait) {
        await emitAudit({ operation: 'ingest_event', outcome: 'denied', code: 'unsupported_trait', deviceId, requestId: eventId });
        return Object.freeze({ ok: false, code: 'unsupported_trait', error: 'Event trait is not supported' });
      }
      const ts = parseTimestamp(event.timestamp);
      const currentTime = now();
      if (ts === null || ts < currentTime - maxEventAgeMs || ts > currentTime + maxFutureSkewMs) {
        await emitAudit({ operation: 'ingest_event', outcome: 'denied', code: 'stale_event', deviceId, requestId: eventId });
        return Object.freeze({ ok: false, code: 'stale_event', error: 'Event timestamp is stale or out of range' });
      }
      const sanitizedData = sanitizeEventPayload(normalizedTrait, event.data);
      const watermarkKey = `${deviceId}:${normalizedTrait}`;
      let outcome;
      try {
        outcome = await runAtomicEventAccept({
          eventId,
          watermarkKey,
          timestamp: ts,
          minTimestamp: currentTime - maxEventAgeMs
        });
      } catch {
        outcome = null;
      }
      if (outcome?.status === 'duplicate') {
        await emitAudit({ operation: 'ingest_event', outcome: 'ignored', code: 'duplicate_event', deviceId, requestId: eventId, replayed: true });
        return Object.freeze({ ok: false, code: 'duplicate_event', error: 'Duplicate event ignored' });
      }
      if (outcome?.status === 'stale') {
        await emitAudit({ operation: 'ingest_event', outcome: 'denied', code: 'stale_event', deviceId, requestId: eventId });
        return Object.freeze({ ok: false, code: 'stale_event', error: 'Out-of-order stale event rejected' });
      }
      if (outcome?.status !== 'accepted') {
        await emitAudit({ operation: 'ingest_event', outcome: 'error', code: 'storage_unavailable', deviceId, requestId: eventId });
        return Object.freeze({ ok: false, code: 'storage_unavailable', error: 'Event store unavailable' });
      }

      const isCameraEvent = CAMERA_EVENT_TRAITS.has(normalizedTrait);
      const sanitized = Object.freeze({
        eventId,
        deviceId,
        trait: normalizedTrait,
        timestamp: ts,
        hasMedia: isCameraEvent,
        mediaExposed: false,
        data: sanitizedData
      });
      await emitAudit({ operation: 'ingest_event', outcome: 'allowed', code: 'ok', deviceId, requestId: eventId });
      return Object.freeze({ ok: true, accepted: true, event: sanitized });
    }
  });
}
