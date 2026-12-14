import {DatabaseSync} from 'node:sqlite';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createBenefitsStore} from '../src/benefits/storage.js';
export const NOW = Date.parse('2026-12-28T12:00:00.000Z');
export const OWNER = {id: 'synthetic-owner', role: 'owner'};
export function benefit(overrides = {}) {
 return {id: 'ben-one', accountIdentity: 'acct-one', cardLabel: 'Synthetic card', title: 'Monthly membership', merchant: 'streamco', promotionTermsKey: 'monthly-membership', entitlementType: 'membership_credit', totalValueCents: 1500, currency: 'USD', cycleStart: '2026-12-01T00:00:00.000Z', cycleEnd: '2027-01-01T00:00:00.000Z', ...overrides};
}
export function evidence(kind, amountCents, overrides = {}) {
 return {referenceId: `ref-${kind}`, benefitId: 'ben-one', kind, amountCents, occurredAt: '2026-12-10T12:00:00.000Z', ...overrides};
}
export function wrapDatabase(db) {
 const prepare = (sql, args = []) => ({
  bind(...values) { return prepare(sql, values); },
  async first() { return db.prepare(sql).get(...args) ?? null; },
  async all() { return {success: true, results: db.prepare(sql).all(...args)}; },
  execute() { const result = db.prepare(sql).run(...args); return {success: true, meta: {changes: Number(result.changes)}}; },
  async run() { return this.execute(); }
 });
 return {prepare, async batch(statements) {
  db.exec('BEGIN IMMEDIATE');
  try { const results = statements.map(statement => statement.execute()); db.exec('COMMIT'); return results; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
 }};
}
export function fixture(t) {
 const dir = mkdtempSync(join(tmpdir(), 'benefits-test-'));
 const path = join(dir, 'benefits.sqlite');
 const db = new DatabaseSync(path), connections = [db];
 db.exec(readFileSync(new URL('../migrations/0011_benefits.sql', import.meta.url), 'utf8'));
 const env = {BENEFITS_ENABLED: 'true', GOOGLE_VAULT_KEY: btoa('x'.repeat(32)), DB: wrapDatabase(db)};
 t.after(() => { for (const connection of connections) connection.close(); rmSync(dir, {recursive: true, force: true}); });
 return {db, path, env, store: createBenefitsStore(env), connect() { const connection = new DatabaseSync(path); connections.push(connection); return connection; }};
}
