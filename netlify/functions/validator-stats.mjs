// GET /api/validator-stats — read-only relay of our validator's public metrics.
// Some ISPs block the addresses Stakewiz resolves to, so visitors get the numbers
// from our own domain. It takes no input: one fixed upstream, numbers only.
import { statsResponse } from '../lib/stats-response.mjs';
import { fetchStakewiz } from '../../src/modules/validator-stats.js';

export default async () => statsResponse({
  load: fetchStakewiz,
  cache: await globalThis.caches?.open('validator-stats'),
});

export const config = { path: '/api/validator-stats', method: 'GET' };
