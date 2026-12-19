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

async function askOne(url, [program, config], now, onRefused) {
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
    // First thing after the answer: parallel queries look at the deadline right away.
    onRefused(parseRetryAfter(response.headers.get('retry-after'), now()) || DEFAULT_REST_MS);
    throw new Error('HTTP 429');
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { result, error } = await response.json();
  if (!Array.isArray(result)) throw new Error(`RPC error ${Number(error?.code) || 'without a result'}`);
  return requirePubkeys(result.map(account => account?.pubkey));
}

// Each endpoint at most once, skipping those that asked for a rest. Query 0 starts
// at the first endpoint and query 1 at the second, so one lookup costs each of them
// one query.
//
// The rest times live in the memory of this function instance and are not shared:
// the limit is counted per network address and instances have different ones
// (measured 2026-12-19: 19 lookups in 5.5 s passed, one address gets about 5). A
// refusal is addressed to the instance that received it, and it honours the term
// in full.
export function createAsker(now = Date.now) {
  const rests = createRests(now);

  return async function ask(query, start = 0) {
    let lastError = new Error('Both endpoints are over their limit');
    for (let i = 0; i < UPSTREAMS.length; i++) {
      const url = UPSTREAMS[(start + i) % UPSTREAMS.length];
      // Nothing may be awaited between this check and the request: a parallel query
      // could be refused in between.
      if (rests.left(url) > 0) continue;
      try {
        return await askOne(url, query, now, ms => rests.extend(url, ms));
      } catch (err) {
        lastError = err;
      }
    }
    const waits = UPSTREAMS.map(url => rests.left(url)).filter(ms => ms > 0);
    if (waits.length > 0) lastError.retryAfter = Math.ceil(Math.min(...waits) / 1000);
    throw lastError;
  };
}

const askUpstreams = createAsker();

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
    // All of them, even after a failure: the longest wait is the one to pass on.
    const results = await Promise.allSettled(QUERIES[kind](body.key).map((query, index) => ask(query, index)));
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length > 0) throw failures.sort((a, b) => (b?.retryAfter ?? 0) - (a?.retryAfter ?? 0))[0];
    return reply(200, { pubkeys: requirePubkeys(results.flatMap(result => result.value)) });
  } catch (err) {
    console.warn('Account lookup failed:', err?.message);
    return reply(503, { error: 'Account lookup is unavailable' }, err?.retryAfter ? { 'Retry-After': String(err.retryAfter) } : {});
  }
}
