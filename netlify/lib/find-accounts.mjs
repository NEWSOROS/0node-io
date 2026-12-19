import {
  CONFIG_PROGRAM,
  STAKE_AUTHORITY_OFFSETS,
  STAKE_PROGRAM,
  createRests,
  parseRetryAfter,
  requirePubkeys,
  stakeDiscoveryConfig,
  validatorInfoDiscoveryConfig,
} from '../../src/modules/rpc-accounts.js';
import { isValidPubkey } from '../../src/modules/stake-utils.js';
import { jsonResponse } from './json-response.mjs';

// Solana's own public endpoints. They still serve indexed queries but answer 403
// to any browser Origin, and allow about 5 such queries per 10 s from one address.
// After a 429 they must be left alone: measured 2026-12-19, asking again during
// the Retry-After period keeps the limit on for as long as one keeps asking.
const UPSTREAMS = ['https://api.mainnet.solana.com', 'https://api.mainnet-beta.solana.com'];
const ATTEMPT_TIMEOUT_MS = 4_000;
const DEFAULT_REST_MS = 10_000;
const MAX_BODY_LENGTH = 200;

// The only queries this relay can make. The caller chooses a kind and one address.
const QUERIES = {
  'stake-accounts': wallet => STAKE_AUTHORITY_OFFSETS.map(offset => [STAKE_PROGRAM, stakeDiscoveryConfig(offset, wallet)]),
  'validator-info': identity => [[CONFIG_PROGRAM, validatorInfoDiscoveryConfig(identity)]],
};

async function askOne(url, [program, config], now) {
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      { jsonrpc: '2.0', id: 1, method: 'getProgramAccounts', params: [program, { ...config, commitment: 'confirmed' }] },
      (_, value) => (typeof value === 'bigint' ? Number(value) : value),
    ),
    signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
  });
  if (response.status === 429) {
    const restMs = parseRetryAfter(response.headers.get('retry-after'), now()) || DEFAULT_REST_MS;
    throw Object.assign(new Error('HTTP 429'), { restMs });
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { result, error } = await response.json();
  if (!Array.isArray(result)) throw new Error(`RPC error ${Number(error?.code) || 'without a result'}`);
  return requirePubkeys(result.map(account => account?.pubkey));
}

// Rest times shared by all function instances in the region (Netlify Cache API).
// Holds an endpoint name and a time, nothing about visitors.
//
// The cache has no compare-and-set: a shorter rest written to the same entry would
// replace a longer one. So every length has its own entry, rounded up, and an
// endpoint rests while any of them exists. Writing the same entry again only
// restarts its life, which is never too short. The extra second covers delivery.
const REST_LENGTHS_S = [10, 30, 60, 300, 3_600, 86_400, 604_800];
const restKey = (url, length) => `https://0node.io/api/find-accounts/rest/${new URL(url).host}/${length}`;

export const sharedRest = (openCache, now = Date.now) => ({
  async left(url) {
    try {
      const cache = await openCache();
      if (!cache) return 0;
      const found = await Promise.all(REST_LENGTHS_S.map(async length => {
        const saved = await cache.match(restKey(url, length));
        return saved ? Math.max(1, Number(await saved.text()) - now() || 0) : 0;
      }));
      return Math.max(...found);
    } catch {
      return 0; // the instance still has its own memory
    }
  },
  async extend(url, ms) {
    const length = REST_LENGTHS_S.find(seconds => seconds * 1000 >= ms) ?? REST_LENGTHS_S.at(-1);
    try {
      await (await openCache())?.put(restKey(url, length), new Response(String(now() + (length + 1) * 1000), {
        headers: { 'Content-Type': 'text/plain', 'Cache-Control': `public, s-maxage=${length + 1}` },
      }));
    } catch { /* own memory is enough for this instance */ }
  },
});

// Each endpoint at most once, skipping those that asked for a rest. Query 0 starts
// at the first endpoint and query 1 at the second, so one lookup costs each of them
// one query.
export function createAsker({ now = Date.now, shared = { left: async () => 0, extend: async () => {} } } = {}) {
  const own = createRests(now);

  return async function ask(query, start = 0) {
    let lastError = new Error('Both endpoints are over their limit');
    for (let i = 0; i < UPSTREAMS.length; i++) {
      const url = UPSTREAMS[(start + i) % UPSTREAMS.length];
      const restElsewhere = await shared.left(url);
      // Nothing may be awaited between this check and the request: a parallel query
      // could be refused in between.
      if (restElsewhere > 0 || own.left(url) > 0) continue;
      try {
        return await askOne(url, query, now);
      } catch (err) {
        lastError = err;
        if (!err.restMs) continue;
        own.extend(url, err.restMs);
        await shared.extend(url, err.restMs);
      }
    }
    const rests = (await Promise.all(UPSTREAMS.map(async url => Math.max(await shared.left(url), own.left(url))))).filter(ms => ms > 0);
    if (rests.length > 0) lastError.retryAfter = Math.ceil(Math.min(...rests) / 1000);
    throw lastError;
  };
}

const askUpstreams = createAsker({ shared: sharedRest(() => globalThis.caches?.open('find-accounts')) });

// Other sites must not spend our quota through their visitors' browsers.
function isSameOrigin(request) {
  const origin = request.headers.get('origin');
  return origin !== null && URL.canParse(origin) && new URL(origin).host === new URL(request.url).host;
}

const reply = (status, body, headers) => jsonResponse(status, body, { 'Cache-Control': 'no-store', ...headers });

// The address arrives in the body, never in the URL, and must not be logged.
export async function findAccounts(request, ask = askUpstreams) {
  if (!isSameOrigin(request)) return reply(403, { error: 'Forbidden' });

  let body = null;
  try {
    const text = await request.text();
    if (text.length <= MAX_BODY_LENGTH) body = JSON.parse(text);
  } catch { /* rejected below */ }
  const kind = body?.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(QUERIES, kind) || !isValidPubkey(body.key)) {
    return reply(400, { error: 'Bad request' });
  }

  try {
    const found = await Promise.all(QUERIES[kind](body.key).map((query, index) => ask(query, index)));
    return reply(200, { pubkeys: requirePubkeys(found.flat()) });
  } catch (err) {
    console.warn('Account lookup failed:', err?.message);
    return reply(503, { error: 'Account lookup is unavailable' }, err?.retryAfter ? { 'Retry-After': String(err.retryAfter) } : {});
  }
}
