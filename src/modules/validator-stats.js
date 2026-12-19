// Validator metrics: where they come from and what counts as a valid number.
// Shared by the page (validator.js) and the Netlify relay (netlify/lib), so it
// must not touch the DOM or browser storage.
//
// We query by vote account (6cvBCfFX...rryR). The identity pubkey
// (6NDen7aDi...Q5Pg) is only for node-level infra tools.

import { createRests, restingFetch } from './rests.js';

const VOTE_ACCOUNT = '6cvBCfFXugkTqgSFVPvzhoWaLbhHWvZfSsZadWP5rryR';
const STAKEWIZ_URL = `https://api.stakewiz.com/validator/${VOTE_ACCOUNT}`;

export const RELAY_URL = '/api/validator-stats';

const FIELD_RANGES = {
  total_apy: [0, 100],
  staking_apy: [0, 100],
  jito_apy: [0, 100],
  commission: [0, 100],
  uptime: [0, 100],
  vote_success: [0, 100],
  skip_rate: [0, 100],
  stake_weight: [0, 100],
};

// Stakewiz has returned commission both as a percent (5) and as basis points
// (500). Normalize at the API boundary and reject impossible values before
// they can reach the page or persist in localStorage.
export function normalizeValidatorStats(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid validator stats payload');

  const normalized = {};
  for (const [key, [min, max]] of Object.entries(FIELD_RANGES)) {
    if (raw[key] == null || raw[key] === '') continue;
    let value = Number(raw[key]);
    if (!Number.isFinite(value)) continue;
    if (key === 'commission' && value > 100 && value <= 10_000) value /= 100;
    if (value < min || value > max) continue;
    normalized[key] = value;
  }

  if (Object.keys(normalized).length === 0) {
    throw new Error('Validator stats payload contains no valid metrics');
  }
  return normalized;
}

const ownRests = createRests();

export async function fetchStakewiz(timeoutMs = 6_000, rests = ownRests) {
  const response = await restingFetch(STAKEWIZ_URL, { signal: AbortSignal.timeout(timeoutMs) }, rests);
  if (!response.ok) throw new Error(`Stakewiz ${response.status}`);
  return normalizeValidatorStats(await response.json());
}

// The relay answers { data, ts }: the numbers and when Stakewiz gave them.
export async function fetchRelay(timeoutMs = 8_000, rests = ownRests) {
  const response = await restingFetch(RELAY_URL, { signal: AbortSignal.timeout(timeoutMs) }, rests);
  if (!response.ok) throw new Error(`Relay ${response.status}`);
  return parseSnapshot(await response.json());
}

export function parseSnapshot(raw, now = Date.now()) {
  const ts = Number(raw?.ts);
  if (!Number.isFinite(ts) || ts <= 0) throw new Error('Validator stats have no timestamp');
  return { data: normalizeValidatorStats(raw.data), ts: Math.min(ts, now) };
}
