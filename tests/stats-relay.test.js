import { describe, expect, test } from 'bun:test';
import { statsResponse } from '../netlify/lib/stats-response.mjs';
import { RELAY_URL, normalizeValidatorStats, parseSnapshot } from '../src/modules/validator-stats.js';

const STATS = { total_apy: 5.2, commission: 5 };
const fakeCache = () => {
  const entries = new Map();
  return { entries, put: async (key, response) => entries.set(key, response), match: async key => entries.get(key)?.clone() };
};
const down = async () => { throw new Error('Stakewiz 502'); };

describe('validator stats relay', () => {
  test('returns the numbers with their time and lets the CDN cache them', async () => {
    const response = await statsResponse({ load: async () => STATS, cache: fakeCache(), now: 1_000 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: STATS, ts: 1_000 });
    expect(response.headers.get('netlify-cdn-cache-control')).toContain('s-maxage=300');
    expect(response.headers.get('cache-control')).toContain('max-age=0');
  });

  test('can never act as a page on our origin', async () => {
    for (const load of [async () => STATS, down]) {
      const { headers } = await statsResponse({ load, cache: fakeCache() });
      expect(headers.get('content-type')).toStartWith('application/json');
      expect(headers.get('x-content-type-options')).toBe('nosniff');
      expect(headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  test('upstream text and unknown fields do not pass through', () => {
    const raw = { total_apy: '5.2', name: '<script>alert(1)</script>', image: 'https://evil.example', uptime: '<img src=x>' };
    expect(normalizeValidatorStats(raw)).toEqual({ total_apy: 5.2 });
  });

  test('keeps the last known numbers and their real time during an outage', async () => {
    const cache = fakeCache();
    await statsResponse({ load: async () => STATS, cache, now: 1_000 });
    const response = await statsResponse({ load: down, cache, now: 9_000_000 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: STATS, ts: 1_000 });
  });

  test('says it is unavailable instead of inventing numbers', async () => {
    for (const cache of [undefined, fakeCache(), { match: down, put: down }]) {
      const response = await statsResponse({ load: down, cache });
      expect(response.status).toBe(503);
      expect(response.headers.get('netlify-cdn-cache-control')).toBe('no-store');
    }
    const broken = { match: down, put: down };
    expect((await statsResponse({ load: async () => STATS, cache: broken })).status).toBe(200);
  });

  test('snapshots without a usable time or numbers are rejected', () => {
    expect(() => parseSnapshot({ data: STATS })).toThrow();
    expect(() => parseSnapshot({ data: {}, ts: 1 })).toThrow();
    expect(() => parseSnapshot(null)).toThrow();
    expect(parseSnapshot({ data: STATS, ts: 9_999 }, 5_000).ts).toBe(5_000); // a clock ahead of ours
  });

  test('the page asks the same path the function serves', async () => {
    const { config } = await import('../netlify/functions/validator-stats.mjs');
    expect(config.path).toBe(RELAY_URL);
  });
});
