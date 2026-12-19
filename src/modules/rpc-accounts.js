import { isValidPubkey } from './stake-utils.js';

// ============================================
// RPC account lookups
//
// Free public RPCs no longer agree on what they serve: the ones that still
// answer getProgramAccounts (an indexed query) return raw base64 even when
// jsonParsed is requested, while the jsonParsed-capable ones refuse indexed
// queries. Every lookup is therefore split in two: discover pubkeys with a
// zero-length data slice, then read parsed data with getMultipleAccounts.
// ============================================

export const STAKE_PROGRAM = 'Stake11111111111111111111111111111111111111';
export const CONFIG_PROGRAM = 'Config1111111111111111111111111111111111111';
export const VALIDATOR_INFO_PROGRAM = 'Va1idator1nfo111111111111111111111111111111';
export const MULTIPLE_ACCOUNTS_LIMIT = 100;

const STAKE_ACCOUNT_SIZE = 200n;
// Stake account: 4-byte state tag + 8-byte rent reserve, then the staker
// (offset 12) and withdrawer (offset 44) authorities.
export const STAKE_AUTHORITY_OFFSETS = [12n, 44n];
// Config account: 1-byte key count, then 33-byte (pubkey + signer flag)
// entries; validator-info stores the validator identity as the second key.
const VALIDATOR_INFO_IDENTITY_OFFSET = 34n;

const PUBKEYS_ONLY = { encoding: 'base64', dataSlice: { offset: 0, length: 0 } };

export function stakeDiscoveryConfig(authorityOffset, walletAddress) {
  return {
    ...PUBKEYS_ONLY,
    filters: [
      { dataSize: STAKE_ACCOUNT_SIZE },
      { memcmp: { offset: authorityOffset, bytes: walletAddress, encoding: 'base58' } },
    ],
  };
}

export function validatorInfoDiscoveryConfig(identity) {
  return {
    ...PUBKEYS_ONLY,
    filters: [
      { memcmp: { offset: VALIDATOR_INFO_IDENTITY_OFFSET, bytes: identity, encoding: 'base58' } },
    ],
  };
}

// Retry-After in ms: whole seconds or an HTTP date. null when absent or unusable.
export function parseRetryAfter(header, now = Date.now()) {
  const text = header?.trim();
  if (!text) return null;
  const ms = /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

// Who asked to be left alone and until when. A deadline can only move forward, so
// parallel answers may arrive in any order. Both methods are synchronous: do not
// put an await between reading a deadline and acting on it.
export function createRests(now = Date.now) {
  const until = new Map();
  return {
    extend(key, ms) { until.set(key, Math.max(until.get(key) ?? 0, now() + ms)); },
    left(key) { return Math.max(0, (until.get(key) ?? 0) - now()); },
  };
}

// Dropping malformed entries could turn a broken answer into "no accounts", so
// one bad entry rejects the whole list.
export function requirePubkeys(pubkeys) {
  if (!Array.isArray(pubkeys) || !pubkeys.every(isValidPubkey)) throw new Error('Malformed account list');
  return [...new Set(pubkeys)];
}

export const FIND_ACCOUNTS_URL = '/api/find-accounts';

// Discovery through our Netlify relay (netlify/lib/find-accounts.mjs). Throws on
// any failure: "could not look" must never be shown as "nothing found".
export async function findAccountsViaRelay(kind, key, timeoutMs = 12_000) {
  const response = await fetch(FIND_ACCOUNTS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, key }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw Object.assign(new Error(`Relay ${response.status}`), {
      retryAfterMs: parseRetryAfter(response.headers.get('retry-after')) ?? 0,
    });
  }
  return requirePubkeys((await response.json())?.pubkeys);
}

export function chunk(items, size = MULTIPLE_ACCOUNTS_LIMIT) {
  const batches = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

export function isRateLimitError(err) {
  return err?.context?.statusCode === 429;
}

// Wraps a kit transport so that no request leaves before the endpoint's Retry-After
// is over. Until then callers get the refusal it already gave, so to them it looks
// exactly like asking and being refused again.
export function restingTransport(url, send, rests) {
  let refusal = null;
  return async (request) => {
    if (refusal && rests.left(url) > 0) throw refusal;
    try {
      return await send(request);
    } catch (err) {
      const restMs = isRateLimitError(err) ? parseRetryAfter(err.context.headers?.get?.('retry-after')) : null;
      if (restMs) {
        rests.extend(url, restMs);
        refusal = err;
      }
      throw err;
    }
  };
}

// The provider never took the request: an HTTP error status or a network
// failure (fetch rejects with TypeError). A JSON-RPC error is a node's answer.
export function isTransportError(err) {
  return err?.context?.statusCode != null || err instanceof TypeError;
}

// Some providers silently answer a jsonParsed request with raw base64.
export function hasParsedData(account) {
  const parsed = account?.data?.parsed;
  return !!parsed && typeof parsed === 'object';
}

// getMultipleAccounts(jsonParsed) results → the { pubkey, lamports, parsed }
// records the stake UI renders. Anything that is not a parsed Stake-program
// account (closed since discovery, unparsed, malformed) is dropped.
export function toStakeRecords(pubkeys, accounts) {
  const records = [];
  pubkeys.forEach((pubkey, i) => {
    const account = accounts[i];
    if (!isValidPubkey(pubkey) || account?.owner !== STAKE_PROGRAM) return;
    if (!hasParsedData(account)) return;
    const parsed = account.data.parsed;
    // The voter ends up in href/title attributes downstream.
    const voter = parsed.info?.stake?.delegation?.voter;
    if (voter && !isValidPubkey(voter)) return;
    records.push({ pubkey, lamports: BigInt(account.lamports), parsed });
  });
  return records;
}

// The Config program only enforces signatures for keys flagged as signers, so
// anyone can publish a "validatorInfo" record that merely lists another
// validator's identity. Only a record the identity actually signed is theirs.
export function selectValidatorInfo(accounts, identity) {
  for (const account of accounts) {
    if (account?.owner !== CONFIG_PROGRAM) continue;
    const parsed = account.data?.parsed;
    if (parsed?.type !== 'validatorInfo') continue;
    const keys = Array.isArray(parsed.info?.keys) ? parsed.info.keys : [];
    if (keys[0]?.pubkey !== VALIDATOR_INFO_PROGRAM) continue;
    if (!keys.some(key => key?.pubkey === identity && key?.signer === true)) continue;
    const configData = parsed.info?.configData;
    return configData && typeof configData === 'object' ? configData : {};
  }
  return null;
}
