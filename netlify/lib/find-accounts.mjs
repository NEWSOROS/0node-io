import {
  CONFIG_PROGRAM,
  STAKE_AUTHORITY_OFFSETS,
  STAKE_PROGRAM,
  stakeDiscoveryConfig,
  validatorInfoDiscoveryConfig,
} from '../../src/modules/rpc-accounts.js';
import { isValidPubkey } from '../../src/modules/stake-utils.js';
import { jsonResponse } from './json-response.mjs';

// Solana's own public endpoints. They still serve indexed queries but answer 403
// to any browser Origin, and allow about 10 such queries per 10 s from one address.
const UPSTREAMS = ['https://api.mainnet.solana.com', 'https://api.mainnet-beta.solana.com'];
const ATTEMPT_TIMEOUT_MS = 4_000;
const TOTAL_TIMEOUT_MS = 9_000;
const MAX_BODY_LENGTH = 200;

// The only queries this relay can make. The caller chooses a kind and one address.
const QUERIES = {
  'stake-accounts': wallet => STAKE_AUTHORITY_OFFSETS.map(offset => [STAKE_PROGRAM, stakeDiscoveryConfig(offset, wallet)]),
  'validator-info': identity => [[CONFIG_PROGRAM, validatorInfoDiscoveryConfig(identity)]],
};

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function askOne(url, [program, config], signal) {
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      { jsonrpc: '2.0', id: 1, method: 'getProgramAccounts', params: [program, { ...config, commitment: 'confirmed' }] },
      (_, value) => (typeof value === 'bigint' ? Number(value) : value),
    ),
    signal: AbortSignal.any([signal, AbortSignal.timeout(ATTEMPT_TIMEOUT_MS)]),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { result, error } = await response.json();
  if (!Array.isArray(result)) throw new Error(`RPC error ${Number(error?.code) || 'without a result'}`);
  return result.map(account => account?.pubkey);
}

// Both endpoints twice, starting from a random one so the load is shared.
export async function askUpstreams(query, { pause = wait } = {}) {
  const signal = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  const first = Math.random() < 0.5 ? 0 : 1;
  let lastError;
  for (let attempt = 0; attempt < UPSTREAMS.length * 2; attempt++) {
    if (attempt === UPSTREAMS.length) await pause(1_000);
    try {
      return await askOne(UPSTREAMS[(first + attempt) % UPSTREAMS.length], query, signal);
    } catch (err) {
      lastError = err;
      if (signal.aborted) break;
    }
  }
  throw lastError;
}

// Other sites must not spend our quota through their visitors' browsers.
function isSameOrigin(request) {
  const origin = request.headers.get('origin');
  return origin !== null && URL.canParse(origin) && new URL(origin).host === new URL(request.url).host;
}

const reply = (status, body) => jsonResponse(status, body, { 'Cache-Control': 'no-store' });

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
    const found = await Promise.all(QUERIES[kind](body.key).map(query => ask(query)));
    return reply(200, { pubkeys: [...new Set(found.flat())].filter(isValidPubkey) });
  } catch (err) {
    console.warn('Account lookup failed:', err?.message);
    return reply(503, { error: 'Account lookup is unavailable' });
  }
}
