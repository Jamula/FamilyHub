// Unmounted, default-off local Amcrest camera integration boundary.
// Supports local-only Home Assistant, ONVIF, RTSP, and local HTTP transports.
// Never exposes camera endpoints publicly, stores credentials in URLs, or sends
// camera media to an AI provider without explicit single-use consent.

export const AMCREST_CAPABILITIES = Object.freeze({
 STATUS: 'status',
 EVENTS: 'events',
 SNAPSHOT: 'snapshot',
 LIVE_STREAM: 'live_stream'
});

export const AMCREST_TRANSPORTS = Object.freeze([
 'home-assistant',
 'onvif',
 'rtsp',
 'http-local'
]);

export const AMCREST_STREAM_PROTOCOLS = Object.freeze([
 'rtsp',
 'onvif',
 'mjpeg'
]);

export const AMCREST_ROOMS = Object.freeze([
 'family',
 'parents',
 'owner'
]);

const VALID_CAPABILITIES = new Set(Object.values(AMCREST_CAPABILITIES));
const VALID_TRANSPORTS = new Set(AMCREST_TRANSPORTS);
const VALID_STREAM_PROTOCOLS = new Set(AMCREST_STREAM_PROTOCOLS);
const VALID_ROOMS = new Set(AMCREST_ROOMS);
const VALID_ROLES = new Set(['owner', 'parent', 'child']);
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/;
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _()'-]{0,99}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/;
const FIRMWARE_PATTERN = /^(?=.{1,64}$)[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/;
const ZONE_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;
const EMBEDDED_IPV4_PATTERN = /(?:^|[^0-9])(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}(?:[^0-9]|$)/;
const HOST_LIKE_PATTERN = /(?:^|[^a-z0-9])localhost(?:$|[^a-z0-9])|\.[a-z]{2,}(?:$|[^a-z0-9])/i;
const LOCAL_DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:local|lan|home\.arpa)$/;
const IPV4_PATTERN = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const MAX_SEEN_EVENTS_PER_DEVICE = 256;
const MAX_REQUEST_CACHE = 256;
const MAX_USED_CONSENTS = 1024;
const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024;

function isPlainObject(value) {
 return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeIntInRange(value, min, max) {
 return Number.isSafeInteger(value) && value >= min && value <= max;
}

function isSafeMetadata(value, pattern) {
 if (typeof value !== 'string') return false;
 const trimmed = value.trim();
 return pattern.test(trimmed) && !EMBEDDED_IPV4_PATTERN.test(trimmed) && !HOST_LIKE_PATTERN.test(trimmed);
}

function sanitizeMetadata(value, pattern, fallback) {
 return isSafeMetadata(value, pattern) ? value.trim() : fallback;
}

function isLocalHost(hostname) {
 const host = hostname.toLowerCase();
 if (!host || host.endsWith('.')) return false;
 if (host === 'localhost') return true;
 if (host.startsWith('[') && host.endsWith(']')) {
  const ip6 = host.slice(1, -1);
  if (ip6.includes('.')) return false;
  if (ip6 === '::1') return true;
  if (/^(?:fc|fd)[0-9a-f]{2}:/.test(ip6)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(ip6)) return true;
  return false;
 }
 const ipv4 = IPV4_PATTERN.exec(host);
 if (ipv4) {
  const octets = ipv4.slice(1).map(Number);
  if (octets.some(o => o > 255)) return false;
  const [a, b] = octets;
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
 }
 return LOCAL_DOMAIN_PATTERN.test(host);
}

export function validateLocalEndpoint(rawUrl, transport) {
 if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 512 || rawUrl !== rawUrl.trim()) {
  return Object.freeze({ ok: false, reason: 'invalid_url' });
 }
 if (!VALID_TRANSPORTS.has(transport)) {
  return Object.freeze({ ok: false, reason: 'invalid_transport' });
 }
 let parsed;
 try {
  parsed = new URL(rawUrl);
 } catch {
  return Object.freeze({ ok: false, reason: 'invalid_url' });
 }
 const allowedProtocols = transport === 'rtsp' ? ['rtsp:', 'rtsps:'] : ['http:', 'https:'];
 if (!allowedProtocols.includes(parsed.protocol)) {
  return Object.freeze({ ok: false, reason: 'invalid_protocol' });
 }
 if (parsed.username || parsed.password) {
  return Object.freeze({ ok: false, reason: 'credentials_not_allowed' });
 }
 if (parsed.search || parsed.hash) {
  return Object.freeze({ ok: false, reason: 'query_or_hash_not_allowed' });
 }
 if (!isLocalHost(parsed.hostname)) {
  return Object.freeze({ ok: false, reason: 'non_local_host' });
 }
 return Object.freeze({
  ok: true,
  protocol: parsed.protocol,
  hostname: parsed.hostname
 });
}

function validateStreamEndpoint(rawUrl, protocol) {
 if (protocol === 'rtsp') return validateLocalEndpoint(rawUrl, 'rtsp');
 if (protocol === 'mjpeg') return validateLocalEndpoint(rawUrl, 'http-local');
 const rtspCheck = validateLocalEndpoint(rawUrl, 'rtsp');
 return rtspCheck.ok ? rtspCheck : validateLocalEndpoint(rawUrl, 'http-local');
}

export function allowCameraRoom(member, room) {
 if (!isPlainObject(member) || typeof member.id !== 'string' || !ID_PATTERN.test(member.id) || !VALID_ROLES.has(member.role)) {
  return false;
 }
 if (room === 'family') return true;
 if (room === 'parents') return member.role === 'owner' || member.role === 'parent';
 if (room === 'owner') return member.role === 'owner';
 return false;
}

function normalizeDevice(raw) {
 if (!isPlainObject(raw)) throw Error('Invalid Amcrest device configuration');
 if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) {
  throw Error('Invalid Amcrest device id');
 }
 if (!isSafeMetadata(raw.label, LABEL_PATTERN)) {
  throw Error(`Invalid Amcrest device label for ${raw.id}`);
 }
 if (!VALID_ROOMS.has(raw.room)) {
  throw Error(`Invalid Amcrest device room for ${raw.id}`);
 }
 if (!VALID_TRANSPORTS.has(raw.transport)) {
  throw Error(`Invalid Amcrest device transport for ${raw.id}`);
 }
 const endpointCheck = validateLocalEndpoint(raw.endpoint, raw.transport);
 if (!endpointCheck.ok) {
  throw Error(`Amcrest device endpoint must be local-only (${endpointCheck.reason})`);
 }
 if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0) {
  throw Error(`Invalid Amcrest device capabilities for ${raw.id}`);
 }
 const capabilities = [];
 const seenCap = new Set();
 for (const cap of raw.capabilities) {
  if (typeof cap !== 'string' || !VALID_CAPABILITIES.has(cap) || seenCap.has(cap)) {
   throw Error(`Invalid Amcrest device capabilities for ${raw.id}`);
  }
  seenCap.add(cap);
  capabilities.push(cap);
 }
 const mjpegSupported = raw.mjpegSupported === undefined ? false : raw.mjpegSupported;
 if (typeof mjpegSupported !== 'boolean') {
  throw Error(`Invalid mjpegSupported flag for ${raw.id}`);
 }
 const rawProtocols = raw.streamProtocols === undefined
  ? (seenCap.has(AMCREST_CAPABILITIES.LIVE_STREAM) ? ['rtsp'] : [])
  : raw.streamProtocols;
 if (!Array.isArray(rawProtocols)) {
  throw Error(`Invalid streamProtocols for ${raw.id}`);
 }
 const streamProtocols = [];
 const seenProto = new Set();
 for (const proto of rawProtocols) {
  if (typeof proto !== 'string' || !VALID_STREAM_PROTOCOLS.has(proto) || seenProto.has(proto)) {
   throw Error(`Invalid streamProtocols for ${raw.id}`);
  }
  if (proto === 'mjpeg' && !mjpegSupported) {
   throw Error(`MJPEG stream protocol requires mjpegSupported for ${raw.id}`);
  }
  seenProto.add(proto);
  streamProtocols.push(proto);
 }
 const model = raw.model === undefined ? 'unknown' : raw.model;
 const firmware = raw.firmware === undefined ? 'unknown' : raw.firmware;
 if (!isSafeMetadata(model, MODEL_PATTERN) || !isSafeMetadata(firmware, FIRMWARE_PATTERN)) {
  throw Error(`Invalid model or firmware metadata for ${raw.id}`);
 }
 return Object.freeze({
  id: raw.id,
  label: raw.label.trim(),
  room: raw.room,
  transport: raw.transport,
  endpoint: raw.endpoint,
  model: model.trim(),
  firmware: firmware.trim(),
  capabilities: Object.freeze(capabilities),
  capabilitySet: seenCap,
  streamProtocols: Object.freeze(streamProtocols),
  mjpegSupported
 });
}

function summarizeDevice(device) {
 return Object.freeze({
  id: device.id,
  label: device.label,
  room: device.room,
  transport: device.transport,
  model: device.model,
  firmware: device.firmware,
  capabilities: device.capabilities,
  streamProtocols: device.streamProtocols,
  mjpegSupported: device.mjpegSupported,
  localOnly: true
 });
}

function disabledResponse() {
 return Object.freeze({
  ok: false,
  code: 'integration_disabled',
  error: 'Amcrest local integration is disabled'
 });
}

function trimMap(map, maxSize) {
 while (map.size > maxSize) {
  const oldestKey = map.keys().next().value;
  map.delete(oldestKey);
 }
}

function isRetryableError(err) {
 if (!err || typeof err !== 'object') return false;
 if (err.name === 'AbortError' || err.code === 'aborted') return false;
 if (err.retryable === true) return true;
 return err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET' || err.code === 'EHOSTUNREACH' || err.code === 'ECONNREFUSED' || err.code === 'timeout';
}

function classifyTransportError(err) {
 if (err && (err.name === 'AbortError' || err.code === 'aborted')) {
  return { code: 'aborted', outcome: 'error', error: 'Camera request was cancelled' };
 }
 if (err && (err.code === 'timeout' || err.code === 'ETIMEDOUT')) {
  return { code: 'device_timeout', outcome: 'offline', error: 'Local camera timed out' };
 }
 if (err && (err.code === 'device_offline' || err.code === 'EHOSTUNREACH' || err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET')) {
  return { code: 'device_unavailable', outcome: 'offline', error: 'Local camera is unavailable' };
 }
 if (err && err.code === 'unsupported_feature') {
  return { code: 'unsupported_feature', outcome: 'unsupported', error: 'Camera feature is not supported by this model or firmware' };
 }
 return { code: 'transport_error', outcome: 'error', error: 'Local camera operation failed' };
}

async function runWithTimeout(fn, timeoutMs, signal) {
 if (signal?.aborted) {
  const err = Error('Aborted');
  err.code = 'aborted';
  throw err;
 }
 const controller = new AbortController();
 const onExternalAbort = () => controller.abort();
 if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
 let timedOut = false;
 const timer = setTimeout(() => {
  timedOut = true;
  controller.abort();
 }, timeoutMs);
 try {
  return await new Promise((resolve, reject) => {
   const onAbort = () => {
    const err = Error(timedOut ? 'Timeout' : 'Aborted');
    err.code = timedOut ? 'timeout' : 'aborted';
    reject(err);
   };
   controller.signal.addEventListener('abort', onAbort, { once: true });
   Promise.resolve()
    .then(() => fn(controller.signal))
    .then(resolve, reject);
  });
 } finally {
  clearTimeout(timer);
  if (signal) signal.removeEventListener('abort', onExternalAbort);
 }
}

export function createAmcrestLocalHub({
 enabled = false,
 devices = [],
 resolveMember,
 authorizeAccess,
 verifyDeviceApproval,
 transport,
 verifyAiMediaConsent,
 audit,
 now = () => Date.now(),
 sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
 maxRetries = 1,
 retryDelayMs = 25,
 timeoutMs = 3000,
 maxEventAgeMs = 300000,
 maxStatusAgeMs = 300000,
 maxFutureSkewMs = 60000,
 dedupeWindowMs = 60000,
 maxAiConsentTtlMs = 300000
} = {}) {
 if (typeof enabled !== 'boolean') {
  throw Error('Invalid Amcrest hub configuration');
 }
 if (!enabled) {
  return Object.freeze({
   enabled: false,
   capabilities: AMCREST_CAPABILITIES,
   async listDevices() { return disabledResponse(); },
   async getDeviceStatus() { return disabledResponse(); },
   async getEvents() { return disabledResponse(); },
   async captureSnapshot() { return disabledResponse(); },
   async openLiveStream() { return disabledResponse(); },
   async authorizeAiMediaExport() { return disabledResponse(); }
  });
 }

 if (!Array.isArray(devices) ||
     typeof resolveMember !== 'function' ||
     typeof authorizeAccess !== 'function' ||
     typeof verifyDeviceApproval !== 'function' ||
     !isPlainObject(transport) ||
     (verifyAiMediaConsent !== undefined && typeof verifyAiMediaConsent !== 'function') ||
     (audit !== undefined && typeof audit !== 'function') ||
     typeof now !== 'function' ||
     typeof sleep !== 'function' ||
     !isSafeIntInRange(maxRetries, 0, 3) ||
     !isSafeIntInRange(retryDelayMs, 0, 5000) ||
     !isSafeIntInRange(timeoutMs, 50, 15000) ||
     !isSafeIntInRange(maxEventAgeMs, 1000, 86400000) ||
     !isSafeIntInRange(maxStatusAgeMs, 1000, 86400000) ||
     !isSafeIntInRange(maxFutureSkewMs, 0, 300000) ||
     !isSafeIntInRange(dedupeWindowMs, 1000, 3600000) ||
     !isSafeIntInRange(maxAiConsentTtlMs, 1000, 900000)) {
  throw Error('Invalid Amcrest hub configuration');
 }

 const deviceMap = new Map();
 for (const raw of devices) {
  const normalized = normalizeDevice(raw);
  if (deviceMap.has(normalized.id)) {
   throw Error(`Duplicate Amcrest device id: ${normalized.id}`);
  }
  deviceMap.set(normalized.id, normalized);
 }

 const seenEventsByDevice = new Map();
 const requestCache = new Map();
 const inFlightRequests = new Map();
 const usedConsentIds = new Map();

 function currentTime() {
  const t = now();
  if (!Number.isSafeInteger(t) || t < 0) throw Error('Invalid clock value');
  return t;
 }

 function safeRequestId(raw) {
  if (raw === undefined) return null;
  if (typeof raw !== 'string' || !ID_PATTERN.test(raw)) return undefined;
  return raw;
 }

 function emitAudit(entry) {
  if (!audit) return;
  let at = 0;
  try { at = currentTime(); } catch { at = 0; }
  const payload = Object.freeze({
   at,
   action: entry.action,
   outcome: entry.outcome,
   code: entry.code,
   memberId: entry.memberId ?? null,
   memberRole: entry.memberRole ?? null,
   deviceId: entry.deviceId ?? null,
   room: entry.room ?? null,
   capability: entry.capability ?? null,
   requestId: entry.requestId ?? null
  });
  try {
   Promise.resolve(audit(payload)).catch(() => {});
  } catch {
   // Audit failure must never alter or repeat a camera operation.
  }
 }

 async function resolveVerifiedMember(session) {
  try {
   const member = await resolveMember(session);
   if (!isPlainObject(member) || typeof member.id !== 'string' || !ID_PATTERN.test(member.id) || !VALID_ROLES.has(member.role)) {
    return null;
   }
   return Object.freeze({ id: member.id, role: member.role });
  } catch {
   return null;
  }
 }

 async function checkAuthorized(action, session, deviceId, capability, requestId = null, expectedMemberId = null) {
  const member = await resolveVerifiedMember(session);
  if (!member) {
   emitAudit({ action, outcome: 'denied', code: 'unauthorized_member', deviceId: typeof deviceId === 'string' && ID_PATTERN.test(deviceId) ? deviceId : null, capability, requestId });
   return { ok: false, response: Object.freeze({ ok: false, code: 'unauthorized_member', error: 'Unauthorized member' }) };
  }
  if (typeof deviceId !== 'string' || !ID_PATTERN.test(deviceId)) {
   emitAudit({ action, outcome: 'denied', code: 'invalid_device', memberId: member.id, memberRole: member.role, capability, requestId });
   return { ok: false, response: Object.freeze({ ok: false, code: 'invalid_device', error: 'Invalid device identifier' }) };
  }
  const device = deviceMap.get(deviceId);
  if (!device) {
   emitAudit({ action, outcome: 'denied', code: 'device_not_found', memberId: member.id, memberRole: member.role, deviceId, capability, requestId });
   return { ok: false, response: Object.freeze({ ok: false, code: 'device_not_found', error: 'Camera unavailable' }) };
  }
  if (expectedMemberId !== null && member.id !== expectedMemberId) {
   emitAudit({ action, outcome: 'denied', code: 'unauthorized_member', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability, requestId });
   return { ok: false, response: Object.freeze({ ok: false, code: 'unauthorized_member', error: 'Unauthorized member' }) };
  }
  if (!allowCameraRoom(member, device.room)) {
   emitAudit({ action, outcome: 'denied', code: 'room_denied', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability, requestId });
   return { ok: false, response: Object.freeze({ ok: false, code: 'room_denied', error: 'Access denied for camera room' }) };
  }
  let memberAllowed = false;
  try {
   memberAllowed = (await authorizeAccess({ member, deviceId: device.id, room: device.room, capability })) === true;
  } catch {
   memberAllowed = false;
  }
  if (!memberAllowed) {
   emitAudit({ action, outcome: 'denied', code: 'capability_denied', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability, requestId });
   return { ok: false, response: Object.freeze({ ok: false, code: 'capability_denied', error: 'Access denied for requested camera capability' }) };
  }
  let approved = false;
  try {
   approved = (await verifyDeviceApproval({ deviceId: device.id, capability, memberId: member.id })) === true;
  } catch {
   approved = false;
  }
  if (!approved) {
   emitAudit({ action, outcome: 'denied', code: 'device_unapproved', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability, requestId });
   return { ok: false, response: Object.freeze({ ok: false, code: 'device_unapproved', error: 'Owner device approval is required' }) };
  }
  if (!device.capabilitySet.has(capability)) {
   emitAudit({ action, outcome: 'unsupported', code: 'unsupported_capability', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability, requestId });
   return { ok: false, response: Object.freeze({ ok: false, code: 'unsupported_capability', error: 'Capability is not supported by this camera' }) };
  }
  return { ok: true, member, device };
 }

 function abortedResponse({ action, member, device, capability, requestId }) {
  emitAudit({
   action,
   outcome: 'error',
   code: 'aborted',
   memberId: member.id,
   memberRole: member.role,
   deviceId: device.id,
   room: device.room,
   capability,
   requestId
  });
  return Object.freeze({
   ok: false,
   code: 'aborted',
   error: 'Camera request was cancelled',
   deviceId: device.id,
   room: device.room,
   capability,
   attempts: 0
  });
 }

 function transportErrorResponse(err, { action, member, device, capability, requestId, suppressAudit }) {
  const classified = classifyTransportError(err);
  if (!suppressAudit) {
   emitAudit({
    action,
    outcome: classified.outcome,
    code: classified.code,
    memberId: member.id,
    memberRole: member.role,
    deviceId: device.id,
    room: device.room,
    capability,
    requestId
   });
  }
  return Object.freeze({
   ok: false,
   code: classified.code,
   error: classified.error,
   deviceId: device.id,
   room: device.room,
   capability,
   attempts: err.attempts ?? 1
  });
 }

 async function sleepBackoff(ms, signal) {
  if (!signal) {
   await sleep(ms);
   return;
  }
  let onAbort;
  try {
   await Promise.race([
    sleep(ms),
    new Promise(resolve => {
     onAbort = resolve;
     signal.addEventListener('abort', onAbort, { once: true });
    })
   ]);
  } finally {
   signal.removeEventListener('abort', onAbort);
  }
 }

 async function executeWithRetry(fn, { allowRetry, signal, reauthorize }) {
  let attempts = 0;
  const maxAttempts = allowRetry ? maxRetries + 1 : 1;
  for (;;) {
   if (attempts > 0) {
    if (retryDelayMs > 0) await sleepBackoff(retryDelayMs, signal);
    if (signal?.aborted) {
     const err = Error('Aborted');
     err.code = 'aborted';
     err.attempts = attempts;
     throw err;
    }
    const auth = await reauthorize();
    if (!auth.ok) {
     return { denied: auth.response, attempts };
    }
   }
   attempts++;
   try {
    const value = await runWithTimeout(fn, timeoutMs, signal);
    return { value, attempts };
   } catch (err) {
    if (attempts >= maxAttempts || !isRetryableError(err) || signal?.aborted) {
     err.attempts = attempts;
     throw err;
    }
   }
  }
 }

 function releaseInFlight(cacheKey, entry) {
  if (inFlightRequests.get(cacheKey) === entry) {
   inFlightRequests.delete(cacheKey);
  }
 }

 async function withRequestDedup(cacheKey, { session, signal, opMeta }, work) {
  async function deliverAuthorized(outcome) {
   if (!outcome.result.ok) return outcome;
   const waiterAuth = await checkAuthorized(opMeta.action, session, opMeta.device.id, opMeta.capability, opMeta.requestId, opMeta.member.id);
   return waiterAuth.ok ? outcome : { result: waiterAuth.response, deduplicated: false };
  }
  if (!cacheKey) {
   const result = await work(signal, () => session, () => false);
   if (!result.ok) return { result, deduplicated: false };
   if (!signal) return await deliverAuthorized({ result, deduplicated: false });
   if (signal.aborted) return { result: abortedResponse(opMeta), deduplicated: false };
   let onUnkeyedAbort;
   const unkeyedAbortPromise = new Promise(resolve => {
    onUnkeyedAbort = () => resolve({ result: abortedResponse(opMeta), deduplicated: false });
    signal.addEventListener('abort', onUnkeyedAbort, { once: true });
   });
   try {
    return await Promise.race([deliverAuthorized({ result, deduplicated: false }), unkeyedAbortPromise]);
   } finally {
    signal.removeEventListener('abort', onUnkeyedAbort);
   }
  }
  if (signal?.aborted) {
   return { result: abortedResponse(opMeta), deduplicated: false };
  }
  const nowMs = currentTime();
  const cached = requestCache.get(cacheKey);
  if (cached && cached.expiresAt > nowMs) {
   return { result: cached.value, deduplicated: true };
  }
  if (cached) requestCache.delete(cacheKey);
  let entry = inFlightRequests.get(cacheKey);
  const deduplicated = entry !== undefined;
  if (!entry) {
   const controller = new AbortController();
   const waiters = new Set();
   const created = { controller, waiters, coalesced: false, promise: null };
   created.promise = Promise.resolve()
    .then(() => work(controller.signal, () => waiters.values().next().value?.session, () => controller.signal.aborted))
    .then(result => {
     if (result.ok && !controller.signal.aborted) {
      requestCache.set(cacheKey, { value: result, expiresAt: currentTime() + dedupeWindowMs });
      trimMap(requestCache, MAX_REQUEST_CACHE);
     }
     return result;
    })
    .finally(() => {
     releaseInFlight(cacheKey, created);
    });
   inFlightRequests.set(cacheKey, created);
   entry = created;
  } else {
   entry.coalesced = true;
  }
  const waiter = { session };
  entry.waiters.add(waiter);
  if (!signal) {
   try {
    return await deliverAuthorized({ result: await entry.promise, deduplicated });
   } finally {
    entry.waiters.delete(waiter);
   }
  }
  let onAbort;
  const abortPromise = new Promise(resolve => {
   onAbort = () => {
    entry.waiters.delete(waiter);
    if (entry.waiters.size === 0) {
     releaseInFlight(cacheKey, entry);
     entry.controller.abort();
    }
    resolve({ result: abortedResponse(opMeta), deduplicated: false });
   };
   signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
   return await Promise.race([
    entry.promise.then(result => deliverAuthorized({ result, deduplicated })),
    abortPromise
   ]);
  } finally {
   signal.removeEventListener('abort', onAbort);
   entry.waiters.delete(waiter);
  }
 }

 function transportContext(device) {
  return Object.freeze({
   deviceId: device.id,
   transport: device.transport,
   endpoint: device.endpoint,
   model: device.model,
   firmware: device.firmware
  });
 }

 return Object.freeze({
  enabled: true,
  capabilities: AMCREST_CAPABILITIES,

  async listDevices(session) {
   const member = await resolveVerifiedMember(session);
   if (!member) {
    emitAudit({ action: 'device.list', outcome: 'denied', code: 'unauthorized_member' });
    return Object.freeze({ ok: false, code: 'unauthorized_member', error: 'Unauthorized member' });
   }
   const visible = [];
   for (const device of deviceMap.values()) {
    if (!allowCameraRoom(member, device.room)) continue;
    let allowed = false;
    try {
     allowed = (await authorizeAccess({ member, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.STATUS })) === true;
    } catch {
     allowed = false;
    }
    if (!allowed) continue;
    let approved = false;
    try {
     approved = (await verifyDeviceApproval({ deviceId: device.id, capability: AMCREST_CAPABILITIES.STATUS, memberId: member.id })) === true;
    } catch {
     approved = false;
    }
    if (!approved) continue;
    visible.push(summarizeDevice(device));
   }
   emitAudit({ action: 'device.list', outcome: 'allowed', code: 'ok', memberId: member.id, memberRole: member.role });
   return Object.freeze({ ok: true, devices: Object.freeze(visible) });
  },

  async getDeviceStatus(session, deviceId, { requestId, signal } = {}) {
   const reqId = safeRequestId(requestId);
   if (reqId === undefined) {
    return Object.freeze({ ok: false, code: 'invalid_request', error: 'Invalid requestId' });
   }
   const auth = await checkAuthorized('device.status', session, deviceId, AMCREST_CAPABILITIES.STATUS, reqId);
   if (!auth.ok) return auth.response;
   const { member, device } = auth;
   if (typeof transport.getStatus !== 'function') {
    emitAudit({ action: 'device.status', outcome: 'unsupported', code: 'unsupported_feature', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.STATUS, requestId: reqId });
    return Object.freeze({ ok: false, code: 'unsupported_feature', error: 'Status transport is not supported' });
   }
   const cacheKey = reqId ? `status:${member.id}:${device.id}:${reqId}` : null;
   const opMeta = { action: 'device.status', member, device, capability: AMCREST_CAPABILITIES.STATUS, requestId: reqId };
   const { result, deduplicated } = await withRequestDedup(cacheKey, { session, signal, opMeta }, async (workSignal, getSession, isSharedAborted) => {
    try {
     const { value, attempts, denied } = await executeWithRetry(
      abortSignal => transport.getStatus(transportContext(device), { signal: abortSignal }),
      {
       allowRetry: true,
       signal: workSignal,
       reauthorize: () => checkAuthorized('device.status', getSession(), device.id, AMCREST_CAPABILITIES.STATUS, reqId, member.id)
      }
     );
     if (denied) return denied;
     if (!isPlainObject(value) || typeof value.online !== 'boolean') {
      emitAudit({ action: 'device.status', outcome: 'error', code: 'invalid_transport_response', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.STATUS, requestId: reqId });
      return Object.freeze({ ok: false, code: 'invalid_transport_response', error: 'Invalid camera status response', attempts });
     }
     const nowMs = currentTime();
     const observedAt = value.observedAt === undefined ? nowMs : value.observedAt;
     if (!Number.isSafeInteger(observedAt) || observedAt < 0 || observedAt > nowMs + maxFutureSkewMs) {
      emitAudit({ action: 'device.status', outcome: 'error', code: 'invalid_timestamp', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.STATUS, requestId: reqId });
      return Object.freeze({ ok: false, code: 'invalid_timestamp', error: 'Camera status timestamp is invalid', attempts });
     }
     const stale = (nowMs - observedAt) > maxStatusAgeMs;
     const freshness = stale ? 'stale' : 'fresh';
     if (!value.online) {
      emitAudit({ action: 'device.status', outcome: 'offline', code: 'device_offline', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.STATUS, requestId: reqId });
      return Object.freeze({
       ok: false,
       code: 'device_offline',
       error: 'Local camera is offline',
       deviceId: device.id,
       room: device.room,
       capability: AMCREST_CAPABILITIES.STATUS,
       online: false,
       observedAt,
       stale,
       freshness,
       localOnly: true,
       attempts
      });
     }
     emitAudit({ action: 'device.status', outcome: 'allowed', code: 'ok', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.STATUS, requestId: reqId });
     return Object.freeze({
      ok: true,
      deviceId: device.id,
      room: device.room,
      capability: AMCREST_CAPABILITIES.STATUS,
      transport: device.transport,
      model: sanitizeMetadata(value.model, MODEL_PATTERN, device.model),
      firmware: sanitizeMetadata(value.firmware, FIRMWARE_PATTERN, device.firmware),
      online: true,
      observedAt,
      stale,
      freshness,
      localOnly: true,
      attempts
     });
    } catch (err) {
     return transportErrorResponse(err, { ...opMeta, suppressAudit: isSharedAborted() });
    }
   });
   return deduplicated ? Object.freeze({ ...result, deduplicated: true }) : result;
  },

  async getEvents(session, deviceId, { since, limit = 50, includeStale = false, requestId, signal } = {}) {
   const reqId = safeRequestId(requestId);
   if (reqId === undefined || !isSafeIntInRange(limit, 1, 100) || typeof includeStale !== 'boolean' ||
       (since !== undefined && (!Number.isSafeInteger(since) || since < 0))) {
    return Object.freeze({ ok: false, code: 'invalid_request', error: 'Invalid event query parameters' });
   }
   const auth = await checkAuthorized('device.events', session, deviceId, AMCREST_CAPABILITIES.EVENTS, reqId);
   if (!auth.ok) return auth.response;
   const { member, device } = auth;
   if (typeof transport.getEvents !== 'function') {
    emitAudit({ action: 'device.events', outcome: 'unsupported', code: 'unsupported_feature', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.EVENTS, requestId: reqId });
    return Object.freeze({ ok: false, code: 'unsupported_feature', error: 'Events transport is not supported' });
   }
   const cacheKey = reqId ? `events:${member.id}:${device.id}:${reqId}` : null;
   const opMeta = { action: 'device.events', member, device, capability: AMCREST_CAPABILITIES.EVENTS, requestId: reqId };
   const { result, deduplicated } = await withRequestDedup(cacheKey, { session, signal, opMeta }, async (workSignal, getSession, isSharedAborted) => {
    try {
     const { value, attempts, denied } = await executeWithRetry(
      abortSignal => transport.getEvents(transportContext(device), { since, limit, signal: abortSignal }),
      {
       allowRetry: true,
       signal: workSignal,
       reauthorize: () => checkAuthorized('device.events', getSession(), device.id, AMCREST_CAPABILITIES.EVENTS, reqId, member.id)
      }
     );
     if (denied) return denied;
     if (!Array.isArray(value)) {
      emitAudit({ action: 'device.events', outcome: 'error', code: 'invalid_transport_response', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.EVENTS, requestId: reqId });
      return Object.freeze({ ok: false, code: 'invalid_transport_response', error: 'Invalid camera events response', attempts });
     }
     const nowMs = currentTime();
     const seenKey = `${member.id}:${device.id}`;
     let seenMap = seenEventsByDevice.get(seenKey);
     if (!seenMap) {
      seenMap = new Map();
      seenEventsByDevice.set(seenKey, seenMap);
     }
     for (const [key, exp] of seenMap) {
      if (exp <= nowMs) seenMap.delete(key);
     }
     const batchSeen = new Set();
     const freshEvents = [];
     const staleEvents = [];
     let deduplicatedCount = 0;
     let staleCount = 0;
     let droppedCount = 0;
     for (const item of value) {
      if (!isPlainObject(item) ||
          typeof item.type !== 'string' || !EVENT_TYPE_PATTERN.test(item.type) || HOST_LIKE_PATTERN.test(item.type) ||
          !Number.isSafeInteger(item.occurredAt) || item.occurredAt < 0 ||
          item.occurredAt > nowMs + maxFutureSkewMs) {
       droppedCount++;
       continue;
      }
      if (since !== undefined && item.occurredAt < since) {
       continue;
      }
      const zone = sanitizeMetadata(item.zone, ZONE_PATTERN, 'default');
      const eventId = sanitizeMetadata(item.eventId, ID_PATTERN, `${item.type}:${item.occurredAt}:${zone}`);
      if (seenMap.has(eventId) || batchSeen.has(eventId)) {
       deduplicatedCount++;
       continue;
      }
      batchSeen.add(eventId);
      const stale = (nowMs - item.occurredAt) > maxEventAgeMs;
      const sanitized = Object.freeze({
       eventId,
       type: item.type,
       occurredAt: item.occurredAt,
       zone,
       stale,
       freshness: stale ? 'stale' : 'fresh'
      });
      if (stale) {
       staleCount++;
       if (includeStale) staleEvents.push(sanitized);
      } else {
       freshEvents.push(sanitized);
      }
     }
     freshEvents.sort((a, b) => b.occurredAt - a.occurredAt);
     staleEvents.sort((a, b) => b.occurredAt - a.occurredAt);
     const deliveredEvents = freshEvents.slice(0, limit);
     const deliveredStaleEvents = includeStale ? staleEvents.slice(0, limit) : [];
     for (const evt of deliveredEvents) {
      seenMap.set(evt.eventId, nowMs + dedupeWindowMs);
     }
     for (const evt of deliveredStaleEvents) {
      seenMap.set(evt.eventId, nowMs + dedupeWindowMs);
     }
     trimMap(seenMap, MAX_SEEN_EVENTS_PER_DEVICE);
     emitAudit({ action: 'device.events', outcome: 'allowed', code: 'ok', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.EVENTS, requestId: reqId });
     return Object.freeze({
      ok: true,
      deviceId: device.id,
      room: device.room,
      capability: AMCREST_CAPABILITIES.EVENTS,
      observedAt: nowMs,
      events: Object.freeze(deliveredEvents),
      ...(includeStale ? { staleEvents: Object.freeze(deliveredStaleEvents) } : {}),
      staleCount,
      deduplicatedCount,
      droppedCount,
      stale: deliveredEvents.length === 0 && staleCount > 0,
      localOnly: true,
      attempts
     });
    } catch (err) {
     return transportErrorResponse(err, { ...opMeta, suppressAudit: isSharedAborted() });
    }
   });
   return deduplicated ? Object.freeze({ ...result, deduplicated: true }) : result;
  },

  async captureSnapshot(session, deviceId, { requestId, exportToAi = false, signal } = {}) {
   const reqId = safeRequestId(requestId);
   if (reqId === undefined || typeof exportToAi !== 'boolean') {
    return Object.freeze({ ok: false, code: 'invalid_request', error: 'Invalid snapshot request' });
   }
   if (exportToAi) {
    emitAudit({ action: 'device.snapshot', outcome: 'denied', code: 'ai_media_consent_required', deviceId: typeof deviceId === 'string' && ID_PATTERN.test(deviceId) ? deviceId : null, capability: AMCREST_CAPABILITIES.SNAPSHOT, requestId: reqId });
    return Object.freeze({
     ok: false,
     code: 'ai_media_consent_required',
     error: 'Camera media cannot be sent to an AI provider without explicit per-use consent'
    });
   }
   const auth = await checkAuthorized('device.snapshot', session, deviceId, AMCREST_CAPABILITIES.SNAPSHOT, reqId);
   if (!auth.ok) return auth.response;
   const { member, device } = auth;
   if (typeof transport.captureSnapshot !== 'function') {
    emitAudit({ action: 'device.snapshot', outcome: 'unsupported', code: 'unsupported_feature', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.SNAPSHOT, requestId: reqId });
    return Object.freeze({ ok: false, code: 'unsupported_feature', error: 'Snapshot capture is not supported' });
   }
   const cacheKey = reqId ? `snapshot:${member.id}:${device.id}:${reqId}` : null;
   const opMeta = { action: 'device.snapshot', member, device, capability: AMCREST_CAPABILITIES.SNAPSHOT, requestId: reqId };
   const { result, deduplicated } = await withRequestDedup(cacheKey, { session, signal, opMeta }, async (workSignal, getSession, isSharedAborted) => {
    try {
     const { value, attempts, denied } = await executeWithRetry(
      abortSignal => transport.captureSnapshot(transportContext(device), { signal: abortSignal }),
      {
       allowRetry: true,
       signal: workSignal,
       reauthorize: () => checkAuthorized('device.snapshot', getSession(), device.id, AMCREST_CAPABILITIES.SNAPSHOT, reqId, member.id)
      }
     );
     if (denied) return denied;
     if (!isPlainObject(value) ||
         typeof value.mediaId !== 'string' || !ID_PATTERN.test(value.mediaId) ||
         (value.contentType !== 'image/jpeg' && value.contentType !== 'image/png') ||
         !isSafeIntInRange(value.byteLength, 1, MAX_SNAPSHOT_BYTES)) {
      emitAudit({ action: 'device.snapshot', outcome: 'error', code: 'invalid_transport_response', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.SNAPSHOT, requestId: reqId });
      return Object.freeze({ ok: false, code: 'invalid_transport_response', error: 'Invalid camera snapshot response', attempts });
     }
     const candidateUrl = value.localUrl ?? value.url;
     if (candidateUrl !== undefined) {
      const check = validateLocalEndpoint(candidateUrl, 'http-local');
      if (!check.ok) {
       emitAudit({ action: 'device.snapshot', outcome: 'denied', code: 'non_local_endpoint', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.SNAPSHOT, requestId: reqId });
       return Object.freeze({ ok: false, code: 'non_local_endpoint', error: 'Rejected non-local camera snapshot endpoint', attempts });
      }
     }
     const capturedAt = Number.isSafeInteger(value.capturedAt) ? value.capturedAt : currentTime();
     emitAudit({ action: 'device.snapshot', outcome: 'allowed', code: 'ok', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.SNAPSHOT, requestId: reqId });
     return Object.freeze({
      ok: true,
      deviceId: device.id,
      room: device.room,
      capability: AMCREST_CAPABILITIES.SNAPSHOT,
      mediaId: value.mediaId,
      contentType: value.contentType,
      byteLength: value.byteLength,
      capturedAt,
      localOnly: true,
      aiTransferPermitted: false,
      attempts
     });
    } catch (err) {
     return transportErrorResponse(err, { ...opMeta, suppressAudit: isSharedAborted() });
    }
   });
   return deduplicated ? Object.freeze({ ...result, deduplicated: true }) : result;
  },

  async openLiveStream(session, deviceId, { protocol, exportToAi = false, signal } = {}) {
   if (typeof exportToAi !== 'boolean' || (protocol !== undefined && (typeof protocol !== 'string' || !VALID_STREAM_PROTOCOLS.has(protocol)))) {
    return Object.freeze({ ok: false, code: 'invalid_request', error: 'Invalid live stream request' });
   }
   if (exportToAi) {
    emitAudit({ action: 'device.live_stream', outcome: 'denied', code: 'ai_media_consent_required', deviceId: typeof deviceId === 'string' && ID_PATTERN.test(deviceId) ? deviceId : null, capability: AMCREST_CAPABILITIES.LIVE_STREAM });
    return Object.freeze({
     ok: false,
     code: 'ai_media_consent_required',
     error: 'Camera media cannot be sent to an AI provider without explicit per-use consent'
    });
   }
   const auth = await checkAuthorized('device.live_stream', session, deviceId, AMCREST_CAPABILITIES.LIVE_STREAM);
   if (!auth.ok) return auth.response;
   const { member, device } = auth;
   const selectedProtocol = protocol ?? (
    device.streamProtocols.includes('rtsp') ? 'rtsp' :
    device.streamProtocols.includes('onvif') ? 'onvif' :
    (device.mjpegSupported && device.streamProtocols.includes('mjpeg') ? 'mjpeg' : null)
   );
   if (!selectedProtocol || !device.streamProtocols.includes(selectedProtocol) || (selectedProtocol === 'mjpeg' && !device.mjpegSupported)) {
    emitAudit({ action: 'device.live_stream', outcome: 'unsupported', code: 'unsupported_protocol', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.LIVE_STREAM });
    return Object.freeze({
     ok: false,
     code: 'unsupported_protocol',
     error: selectedProtocol === 'mjpeg'
      ? 'MJPEG live streaming is not supported on this camera firmware; use RTSP or ONVIF'
      : 'Requested live stream protocol is not supported by this camera'
    });
   }
   if (typeof transport.openLiveStream !== 'function') {
    emitAudit({ action: 'device.live_stream', outcome: 'unsupported', code: 'unsupported_feature', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.LIVE_STREAM });
    return Object.freeze({ ok: false, code: 'unsupported_feature', error: 'Live stream transport is not supported' });
   }
   try {
    const { value } = await executeWithRetry(
     abortSignal => transport.openLiveStream(transportContext(device), { protocol: selectedProtocol, signal: abortSignal }),
     { allowRetry: false, signal }
    );
    if (!isPlainObject(value) || typeof value.streamId !== 'string' || !ID_PATTERN.test(value.streamId)) {
     emitAudit({ action: 'device.live_stream', outcome: 'error', code: 'invalid_transport_response', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.LIVE_STREAM });
     return Object.freeze({ ok: false, code: 'invalid_transport_response', error: 'Invalid live stream response' });
    }
    const candidateUrl = value.localUrl ?? value.url;
    if (candidateUrl !== undefined) {
     const check = validateStreamEndpoint(candidateUrl, selectedProtocol);
     if (!check.ok) {
      emitAudit({ action: 'device.live_stream', outcome: 'denied', code: 'non_local_endpoint', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.LIVE_STREAM });
      return Object.freeze({ ok: false, code: 'non_local_endpoint', error: 'Rejected non-local camera stream endpoint' });
     }
    }
    const nowMs = currentTime();
    let expiresAt = nowMs + 60000;
    if (value.expiresAt !== undefined) {
     if (!Number.isSafeInteger(value.expiresAt)) {
      emitAudit({ action: 'device.live_stream', outcome: 'error', code: 'invalid_transport_response', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.LIVE_STREAM });
      return Object.freeze({ ok: false, code: 'invalid_transport_response', error: 'Invalid live stream expiration' });
     }
     if (value.expiresAt <= nowMs) {
      emitAudit({ action: 'device.live_stream', outcome: 'error', code: 'stream_expired', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.LIVE_STREAM });
      return Object.freeze({ ok: false, code: 'stream_expired', error: 'Live stream session is already expired' });
     }
     expiresAt = value.expiresAt;
    }
    const streamOpMeta = { action: 'device.live_stream', member, device, capability: AMCREST_CAPABILITIES.LIVE_STREAM, requestId: null };
    if (signal?.aborted) return abortedResponse(streamOpMeta);
    let deliveryAuth;
    if (!signal) {
     deliveryAuth = await checkAuthorized('device.live_stream', session, device.id, AMCREST_CAPABILITIES.LIVE_STREAM, null, member.id);
    } else {
     let onStreamAbort;
     const streamAbortPromise = new Promise(resolve => {
      onStreamAbort = () => resolve({ aborted: true });
      signal.addEventListener('abort', onStreamAbort, { once: true });
     });
     try {
      deliveryAuth = await Promise.race([
       checkAuthorized('device.live_stream', session, device.id, AMCREST_CAPABILITIES.LIVE_STREAM, null, member.id),
       streamAbortPromise
      ]);
     } finally {
      signal.removeEventListener('abort', onStreamAbort);
     }
    }
    if (deliveryAuth?.aborted || signal?.aborted) return abortedResponse(streamOpMeta);
    if (!deliveryAuth.ok) return deliveryAuth.response;
    emitAudit({ action: 'device.live_stream', outcome: 'allowed', code: 'ok', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.LIVE_STREAM });
    return Object.freeze({
     ok: true,
     deviceId: device.id,
     room: device.room,
     capability: AMCREST_CAPABILITIES.LIVE_STREAM,
     streamId: value.streamId,
     protocol: selectedProtocol,
     expiresAt,
     localOnly: true,
     aiTransferPermitted: false
    });
   } catch (err) {
    const classified = classifyTransportError(err);
    emitAudit({ action: 'device.live_stream', outcome: classified.outcome, code: classified.code, memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability: AMCREST_CAPABILITIES.LIVE_STREAM });
    return Object.freeze({
     ok: false,
     code: classified.code,
     error: classified.error,
     deviceId: device.id,
     room: device.room,
     capability: AMCREST_CAPABILITIES.LIVE_STREAM
    });
   }
  },

  async authorizeAiMediaExport(session, {
   deviceId,
   capability,
   mediaId,
   provider,
   consentId,
   purpose,
   expiresAt,
   confirmation,
   standing = false
  } = {}) {
   if (capability !== AMCREST_CAPABILITIES.SNAPSHOT && capability !== AMCREST_CAPABILITIES.LIVE_STREAM) {
    emitAudit({ action: 'media.ai_export', outcome: 'denied', code: 'invalid_media_capability', deviceId: typeof deviceId === 'string' && ID_PATTERN.test(deviceId) ? deviceId : null });
    return Object.freeze({ ok: false, code: 'invalid_media_capability', error: 'AI media export applies only to snapshot or live_stream media' });
   }
   if (standing !== false) {
    emitAudit({ action: 'media.ai_export', outcome: 'denied', code: 'standing_consent_forbidden', deviceId: typeof deviceId === 'string' && ID_PATTERN.test(deviceId) ? deviceId : null, capability });
    return Object.freeze({ ok: false, code: 'standing_consent_forbidden', error: 'Standing AI media access is forbidden; explicit per-use consent is required' });
   }
   const auth = await checkAuthorized('media.ai_export', session, deviceId, capability);
   if (!auth.ok) return auth.response;
   const { member, device } = auth;
   if (typeof verifyAiMediaConsent !== 'function') {
    emitAudit({ action: 'media.ai_export', outcome: 'denied', code: 'ai_media_consent_required', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability });
    return Object.freeze({ ok: false, code: 'ai_media_consent_required', error: 'AI media export is disabled without an explicit per-use consent verifier' });
   }
   const nowMs = currentTime();
   if (typeof consentId !== 'string' || !ID_PATTERN.test(consentId) ||
       typeof mediaId !== 'string' || !ID_PATTERN.test(mediaId) ||
       typeof provider !== 'string' || !ID_PATTERN.test(provider) ||
       typeof purpose !== 'string' || purpose.trim().length === 0 || purpose.trim().length > 120 ||
       !Number.isSafeInteger(expiresAt) || expiresAt <= nowMs || expiresAt > nowMs + maxAiConsentTtlMs ||
       confirmation === undefined || confirmation === null) {
    emitAudit({ action: 'media.ai_export', outcome: 'denied', code: 'invalid_consent_request', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability });
    return Object.freeze({ ok: false, code: 'invalid_consent_request', error: 'Explicit bounded per-use consent details are required' });
   }
   for (const [id, exp] of usedConsentIds) {
    if (exp <= nowMs) usedConsentIds.delete(id);
   }
   if (usedConsentIds.has(consentId)) {
    emitAudit({ action: 'media.ai_export', outcome: 'denied', code: 'consent_replayed', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability });
    return Object.freeze({ ok: false, code: 'consent_replayed', error: 'Per-use AI media consent has already been used' });
   }
   if (usedConsentIds.size >= MAX_USED_CONSENTS) {
    emitAudit({ action: 'media.ai_export', outcome: 'denied', code: 'consent_capacity_exceeded', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability });
    return Object.freeze({ ok: false, code: 'consent_capacity_exceeded', error: 'AI media consent replay protection capacity is exhausted' });
   }
   usedConsentIds.set(consentId, Infinity);
   const details = Object.freeze({
    consentId,
    memberId: member.id,
    deviceId: device.id,
    room: device.room,
    capability,
    mediaId,
    provider,
    purpose: purpose.trim(),
    expiresAt
   });
   let retentionUntil = expiresAt;
   let verified = false;
   let finalMember = member;
   try {
    try {
     verified = (await verifyAiMediaConsent(session, details, confirmation)) === true;
    } catch {
     verified = false;
    }
    if (!verified) {
     emitAudit({ action: 'media.ai_export', outcome: 'denied', code: 'ai_media_consent_denied', memberId: member.id, memberRole: member.role, deviceId: device.id, room: device.room, capability });
     return Object.freeze({ ok: false, code: 'ai_media_consent_denied', error: 'Explicit per-use AI media consent was denied' });
    }
    const recheck = await checkAuthorized('media.ai_export', session, device.id, capability, null, member.id);
    const verifiedAt = currentTime();
    if (!recheck.ok) {
     if (verifiedAt >= retentionUntil) {
      retentionUntil = verifiedAt + maxAiConsentTtlMs;
     }
     return recheck.response;
    }
    if (verifiedAt >= expiresAt) {
     retentionUntil = verifiedAt + maxAiConsentTtlMs;
     emitAudit({ action: 'media.ai_export', outcome: 'denied', code: 'consent_expired', memberId: recheck.member.id, memberRole: recheck.member.role, deviceId: device.id, room: device.room, capability });
     return Object.freeze({ ok: false, code: 'consent_expired', error: 'Per-use AI media consent expired before verification completed' });
    }
    finalMember = recheck.member;
   } finally {
    usedConsentIds.set(consentId, retentionUntil);
   }
   emitAudit({ action: 'media.ai_export', outcome: 'allowed', code: 'ok', memberId: finalMember.id, memberRole: finalMember.role, deviceId: device.id, room: device.room, capability });
   return Object.freeze({
    ok: true,
    approved: true,
    singleUse: true,
    consentId,
    deviceId: device.id,
    room: device.room,
    capability,
    mediaId,
    provider,
    expiresAt
   });
  }
 });
}
