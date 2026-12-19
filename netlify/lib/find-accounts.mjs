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

// Rest times shared by all function instances in the region (Netlify Cache API).
// Holds an endpoint name and time slots, nothing about visitors.
//
// The cache has no compare-and-set and the last write wins, so a deadline stored in
// it could be replaced by an earlier one. Instead time is cut into slots and a rest
// marks every slot it touches. Marks are only ever added, in any order, so nobody can
// shorten anybody's rest; rounding to whole slots can only lengthen it.
// Slot sizes grow so that any rest needs a handful of marks. The last one covers
// everything longer than a month.
const SLOTS_PER_REST = 6;
const SLOT_SIZES_MS = [...Array.from({ length: 8 }, (_, power) => 2_000 * 6 ** power), 1e15];
const CLOCK_MARGIN_MS = 1_000; // clocks of two instances may differ a little
const YEAR_S = 31_536_000;
const slotKey = (url, size, slot) => `https://0node.io/api/find-accounts/rest/${new URL(url).host}/${size}/${slot}`;

export function sharedRest(openCache, now = Date.now) {
  // Two refused queries mark the same slots. Netlify allows 20 writes per call and
  // silently ignores the rest, so nothing is written twice.
  const marked = new Set();
  return {
    async left(url) {
      try {
        const cache = await openCache();
        if (!cache) return 0;
        const started = now();
        const ends = await Promise.all(SLOT_SIZES_MS.map(async (size) => {
          const current = Math.floor(started / size);
          let slot = current;
          while (await cache.match(slotKey(url, size, slot))) slot++;
          return slot === current ? 0 : slot * size;
        }));
        return Math.max(0, Math.max(...ends) - now());
      } catch {
        return 0; // the instance still has its own memory
      }
    },
    async extend(url, ms) {
      const from = now() - CLOCK_MARGIN_MS;
      const until = now() + ms + CLOCK_MARGIN_MS;
      const size = SLOT_SIZES_MS.find(length => ms <= length * SLOTS_PER_REST);
      try {
        const cache = await openCache();
        if (!cache) return;
        if (marked.size > 1_000) marked.clear();
        const slots = [];
        for (let slot = Math.floor(from / size); slot * size < until; slot++) {
          if (!marked.has(slotKey(url, size, slot))) slots.push(slot);
        }
        await Promise.all(slots.map(async (slot) => {
          // A mark that outlives its slot is harmless, so it lives with a wide margin.
          const seconds = Math.min(YEAR_S, Math.ceil(((slot + 1) * size - from) / 1000) + 60);
          const key = slotKey(url, size, slot);
          marked.add(key);
          try {
            await cache.put(key, new Response('1', {
              headers: { 'Content-Type': 'text/plain', 'Cache-Control': `public, s-maxage=${seconds}` },
            }));
          } catch {
            marked.delete(key);
          }
        }));
      } catch { /* own memory is enough for this instance */ }
    },
  };
}

// Each endpoint at most once, skipping those that asked for a rest. Query 0 starts
// at the first endpoint and query 1 at the second, so one lookup costs each of them
// one query.
export function createAsker({ now = Date.now, shared = { left: async () => 0, extend: async () => {} } } = {}) {
  const own = createRests(now);

  return async function ask(query, start = 0) {
    const seen = createRests(now); // what other instances told us during this call
    let lastError = new Error('Both endpoints are over their limit');
    for (let i = 0; i < UPSTREAMS.length; i++) {
      const url = UPSTREAMS[(start + i) % UPSTREAMS.length];
      seen.extend(url, await shared.left(url));
      // Nothing may be awaited between this check and the request: a parallel query
      // could be refused in between.
      if (seen.left(url) > 0 || own.left(url) > 0) continue;
      let published;
      try {
        return await askOne(url, query, now, (ms) => {
          own.extend(url, ms);
          published = shared.extend(url, ms);
        });
      } catch (err) {
        lastError = err;
        await published; // the instance may be frozen as soon as we answer
      }
    }
    const rests = UPSTREAMS.map(url => Math.max(seen.left(url), own.left(url))).filter(ms => ms > 0);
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
    // All of them, even after a failure: a query may still be publishing a rest time,
    // and the longest wait is the one to pass on.
    const results = await Promise.allSettled(QUERIES[kind](body.key).map((query, index) => ask(query, index)));
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length > 0) throw failures.sort((a, b) => (b?.retryAfter ?? 0) - (a?.retryAfter ?? 0))[0];
    return reply(200, { pubkeys: requirePubkeys(results.flatMap(result => result.value)) });
  } catch (err) {
    console.warn('Account lookup failed:', err?.message);
    return reply(503, { error: 'Account lookup is unavailable' }, err?.retryAfter ? { 'Retry-After': String(err.retryAfter) } : {});
  }
}
