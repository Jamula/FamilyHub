import {seal, open} from '../vault.js';
import {BenefitsError, IMPORT_LIMIT_BYTES, object, normalizeImport, normalizeProfile, normalizeSettings, applyConfirmation, composeBenefits} from './composition.js';
import {createBenefitsStore, digest} from './storage.js';

const json = (data, status = 200) => Response.json(data, {status, headers: {'cache-control': 'no-store', 'x-content-type-options': 'nosniff'}});
const actions = ['import', 'confirm', 'settings'];
async function readBody(request) {
 if (!request.headers.get('content-type')?.startsWith('application/json')) throw new BenefitsError('json_required', 415);
 if (Number(request.headers.get('content-length')) > IMPORT_LIMIT_BYTES) throw new BenefitsError('payload_too_large', 413);
 const reader = request.body?.getReader();
 if (!reader) throw new BenefitsError('invalid_json');
 const chunks = [];
 let size = 0;
 try {
  for (;;) {
   const {value, done} = await reader.read();
   if (done) break;
   size += value.byteLength;
   if (size > IMPORT_LIMIT_BYTES) { await reader.cancel(); throw new BenefitsError('payload_too_large', 413); }
   chunks.push(value);
  }
 } finally { reader.releaseLock(); }
 const bytes = new Uint8Array(size);
 let offset = 0;
 for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
 try { return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)); } catch { throw new BenefitsError('invalid_json'); }
}
function nextState(state, action, payload, nowMs) {
 if (action === 'import') return {...state, dataset: normalizeImport(payload, nowMs), confirmations: []};
 if (action === 'confirm') return applyConfirmation(state, payload, nowMs);
 if (action === 'settings') {
  object(payload, ['profile', 'reminders']);
  return {...state, profile: normalizeProfile(payload.profile), settings: normalizeSettings(payload.reminders)};
 }
 throw new BenefitsError('invalid_action');
}
export async function benefitsAPI(request, env, user, {now = () => Date.now(), store: injectedStore} = {}) {
 if (user?.role !== 'owner' || !user.id) return json({error: 'Owner access required', code: 'owner_required'}, 403);
 if (env.BENEFITS_ENABLED !== 'true') return json({error: 'Benefits are disabled', code: 'benefits_disabled'}, 503);
 try {
  const path = new URL(request.url).pathname;
  const readRoute = ['/api/benefits/private', '/api/benefits/private/notices'].includes(path);
  const writeRoute = ['/api/benefits/private/preview', '/api/benefits/private/commit', '/api/benefits/private/notices/acknowledge'].includes(path);
  if (!readRoute && !writeRoute) return json({error: 'Not found'}, 404);
  if (request.method !== (readRoute ? 'GET' : 'POST')) return json({error: 'Method not allowed'}, 405);
  if (writeRoute && request.headers.get('origin') !== new URL(request.url).origin) return json({error: 'Origin rejected'}, 403);
  const store = injectedStore ?? createBenefitsStore(env);
  if (readRoute) {
   if (path.endsWith('/notices')) return json({notices: await store.notices(user.id)});
   const {state, version} = await store.load(user.id);
   return json({...await composeBenefits(state, user, now()), dataset: state.dataset, version});
  }
  const body = await readBody(request);
  if (path.endsWith('/acknowledge')) {
   object(body, ['noticeId']);
   if (!/^[a-f0-9]{64}$/.test(body.noticeId ?? '')) throw new BenefitsError('invalid_notice');
   await store.acknowledge(user.id, body.noticeId);
   return json({ok: true});
  }
  if (path.endsWith('/preview')) {
   object(body, ['action', 'payload', 'expectedVersion']);
   if (!actions.includes(body.action)) throw new BenefitsError('invalid_action');
   const {state, version} = await store.load(user.id);
   if (body.expectedVersion !== version) throw new BenefitsError('version_conflict', 409);
   const nowMs = now();
   const proposed = nextState(state, body.action, body.payload, nowMs);
   const view = await composeBenefits(proposed, user, nowMs);
   const review = {actorId: user.id, action: body.action, digest: await digest(body.payload), version, expiresAt: nowMs + 600000};
   const token = await seal(env, review, `benefits:review:${user.id}`);
   const commitEnvelope = {reviewToken: token, payload: body.payload, requestId: '0'.repeat(36), confirmExactAction: true};
   if (new TextEncoder().encode(JSON.stringify(commitEnvelope)).byteLength > IMPORT_LIMIT_BYTES) throw new BenefitsError('payload_too_large', 413);
   return json({reviewToken: token, expiresAt: new Date(review.expiresAt).toISOString(), view, warning: body.action === 'import' ? 'This replaces the complete manual dataset and clears previous confirmations. Imported evidence is owner-attested, not a live provider verification.' : 'Review the exact change before saving.'});
  }
  object(body, ['reviewToken', 'payload', 'requestId', 'confirmExactAction']);
  if (body.confirmExactAction !== true) throw new BenefitsError('exact_consent_required', 403);
  if (typeof body.reviewToken !== 'string' || body.reviewToken.length > 4096 || typeof body.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(body.requestId)) throw new BenefitsError('invalid_review');
  let review;
  try { review = await open(env, body.reviewToken, `benefits:review:${user.id}`); } catch { throw new BenefitsError('invalid_review', 403); }
  if (review.actorId !== user.id || !actions.includes(review.action) || review.digest !== await digest(body.payload)) throw new BenefitsError('review_scope_mismatch', 403);
  const fingerprint = await digest(review);
  const prior = await store.receipt(user.id, body.requestId);
  if (prior) {
   if (prior.fingerprint !== fingerprint) throw new BenefitsError('request_conflict', 409);
   return json({ok: true, version: prior.version, replayed: true});
  }
  if (review.expiresAt <= now()) throw new BenefitsError('review_expired', 403);
  const {state, version} = await store.load(user.id);
  if (version !== review.version) {
   const completed = await store.receipt(user.id, body.requestId);
   if (completed) {
    if (completed.fingerprint !== fingerprint) throw new BenefitsError('request_conflict', 409);
    return json({ok: true, version: completed.version, replayed: true});
   }
   throw new BenefitsError('version_conflict', 409);
  }
  const proposed = nextState(state, review.action, body.payload, now());
  await composeBenefits(proposed, user, now());
  if (review.expiresAt <= now()) throw new BenefitsError('review_expired', 403);
  const saved = await store.save(user.id, version, proposed, body.requestId, fingerprint);
  return json({ok: true, ...saved});
 } catch (error) {
  if (error instanceof BenefitsError) return json({error: error.code.replaceAll('_', ' '), code: error.code}, error.status);
  console.error(JSON.stringify({event: 'benefits_operation_failed'}));
  return json({error: 'Private benefits are temporarily unavailable. Reload before retrying.', code: 'benefits_unavailable'}, 503);
 }
}
