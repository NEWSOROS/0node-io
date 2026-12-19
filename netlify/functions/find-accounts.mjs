// POST /api/find-accounts — which stake accounts belong to a wallet.
// Public RPCs that still answer this refuse browsers, so the page asks us.
import { findAccounts } from '../lib/find-accounts.mjs';

export default request => findAccounts(request);

export const config = {
  path: '/api/find-accounts',
  method: 'POST',
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};
