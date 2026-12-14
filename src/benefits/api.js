import {createBenefitsDashboard, REMINDER_DEFAULTS} from './dashboard.js';

const reply = (data, status = 200) => Response.json(data, {
 status, headers: {'cache-control': 'no-store'}
});
const failure = (error, status) => reply({ok: false, error}, status);
const unavailable = (error, availability) => {
 const response = failure(error, 503);
 response.headers.set('x-benefits-availability', availability);
 return response;
};
const configKeys = new Set(Object.keys(REMINDER_DEFAULTS));

export function createBenefitsAPI({enabled = false, loadSnapshot, now = Date.now} = {}) {
 if (typeof enabled !== 'boolean') throw Error('Invalid benefits API enabled flag');
 if (loadSnapshot !== undefined && typeof loadSnapshot !== 'function') throw Error('Invalid benefits snapshot loader');
 if (typeof now !== 'function') throw Error('Invalid benefits API clock');
 return async (request, user) => {
  if (user?.role !== 'owner' || typeof user.id !== 'string' || !user.id || user.active === false) {
   return failure('Only the verified owner can view benefits.', 403);
  }
  const url = new URL(request.url);
  const preview = url.pathname === '/api/benefits/preview';
  if (url.pathname !== '/api/benefits' && !preview) return failure('Not found', 404);
  if (request.method !== (preview ? 'POST' : 'GET')) return failure('Method not allowed', 405);
  if ([...url.searchParams].length) return failure('Query parameters are not supported.', 400);
  if (!enabled) return unavailable('Benefits dashboard is disabled. No sources were accessed.', 'disabled');

  let reminderConfig;
  if (preview) {
   if (request.headers.get('origin') !== url.origin) return failure('Origin rejected', 403);
   if (!request.headers.get('content-type')?.startsWith('application/json')) return failure('JSON required', 415);
   if (Number(request.headers.get('content-length')) > 2048) return failure('Preview settings too large', 413);
   // Bound the body before parsing, including chunked requests without a length.
   const reader = request.body?.getReader();
   const chunks = [];
   let size = 0;
   if (reader) {
    try {
     while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2048) {
       await reader.cancel();
       return failure('Preview settings too large', 413);
      }
      chunks.push(value);
     }
    } catch {
     return failure('Preview settings could not be read.', 400);
    } finally {
     reader.releaseLock();
    }
   }
   let body;
   try {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    body = JSON.parse(new TextDecoder().decode(bytes));
   } catch {
    return failure('Invalid JSON', 400);
   }
   if (!body || Array.isArray(body) || typeof body !== 'object' ||
       Object.keys(body).some(key => !configKeys.has(key))) return failure('Only reminder settings are accepted.', 400);
   reminderConfig = {...REMINDER_DEFAULTS, ...body};
   if (typeof reminderConfig.enabled !== 'boolean' || typeof reminderConfig.includeUnverified !== 'boolean' ||
       !Number.isSafeInteger(reminderConfig.daysBeforeExpiry) || reminderConfig.daysBeforeExpiry < 1 || reminderConfig.daysBeforeExpiry > 31 ||
       !Number.isSafeInteger(reminderConfig.monthEndLeadDays) || reminderConfig.monthEndLeadDays < 1 || reminderConfig.monthEndLeadDays > 31 ||
       !Number.isSafeInteger(reminderConfig.minRemainingValueCents) || reminderConfig.minRemainingValueCents < 0) {
    return failure('Invalid reminder settings. Lead days must be 1-31 and the minimum must be nonnegative integer cents.', 400);
   }
  }
  if (!loadSnapshot) return unavailable('Benefit sources are not connected. Manual confirmation cannot yet be saved.', 'not-connected');
  const actor = Object.freeze({id: user.id, role: 'owner', active: true});
  const dashboard = createBenefitsDashboard({
   enabled: true, resolveActor: async () => actor, now,
   loadSnapshot: async () => {
    const snapshot = await loadSnapshot(actor, Object.freeze({ownerId: actor.id}));
    if (!snapshot || !Array.isArray(snapshot.benefits)) throw Error('Invalid snapshot');
    return snapshot;
   }
  });
  const result = preview
   ? await dashboard.planExpiryReminders(null, {reminderConfig})
   : await dashboard.getDashboard(null);
  if (!result.ok) return failure('Benefit sources are temporarily unavailable. Check the provider directly; no confirmation was saved.', 503);
  return reply(preview ? {...result, previewOnly: true, deliveryEnabled: false} : result);
 };
}
