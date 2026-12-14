export const NOW = Date.parse('2026-03-28T12:00:00.000Z');
export const OWNER = {id: 'synthetic-owner', role: 'owner'};
export function snapshot() {
 const benefit = {
  id: 'synthetic-benefit', ownerId: OWNER.id, accountIdentity: 'synthetic-account',
  cardLabel: 'Synthetic card', provider: 'synthetic', merchant: 'uber', category: 'rideshare',
  title: 'Synthetic monthly benefit', promotionTermsKey: 'monthly',
  totalValueCents: 1500, cycleStart: '2026-03-01T00:00:00.000Z',
  cycleEnd: '2026-04-01T00:00:00.000Z', expiresAt: '2026-04-01T00:00:00.000Z',
  reportedStatus: 'verified_unused', writeCapability: 'manual_only',
  evidence: [{source: 'synthetic', kind: 'manual', summary: 'Synthetic evidence only'}]
 };
 return {
  benefits: [benefit, {...benefit, id: 'duplicate'}, {...benefit, id: 'irrelevant', merchant: 'unfamiliar'}],
  sources: [{
   sourceId: 'synthetic', state: 'available', lastSyncedAt: '2026-03-28T11:00:00.000Z',
   capabilities: {read: 'supported', write: 'manual_only'}
  }],
  profile: {habitMerchants: ['uber']}
 };
}
