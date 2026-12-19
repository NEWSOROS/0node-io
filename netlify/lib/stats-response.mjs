import { jsonResponse } from './json-response.mjs';
import { parseSnapshot } from '../../src/modules/validator-stats.js';

// Cache key of the last good answer. Never requested over the network.
const LAST_KNOWN = 'https://0node.io/api/validator-stats/last-known';
const WEEK = 7 * 24 * 60 * 60;

const reply = (status, body, cdnCache) => jsonResponse(status, body, {
  // Browsers always ask the CDN; query strings do not create cache entries.
  'Cache-Control': 'public, max-age=0, must-revalidate',
  'Netlify-Vary': 'query=_',
  'Netlify-CDN-Cache-Control': cdnCache,
});

async function remember(cache, snapshot) {
  try {
    await cache?.put(LAST_KNOWN, new Response(JSON.stringify(snapshot), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, s-maxage=${WEEK}` },
    }));
  } catch (err) {
    console.warn('Could not save the last known stats:', err?.message);
  }
}

async function recall(cache) {
  try {
    const saved = await cache?.match(LAST_KNOWN);
    return saved ? parseSnapshot(await saved.json()) : null;
  } catch {
    return null;
  }
}

// load() returns validated numbers or throws; cache is a Cache API object.
export async function statsResponse({ load, cache, now = Date.now() }) {
  try {
    const snapshot = { data: await load(), ts: now };
    await remember(cache, snapshot);
    return reply(200, snapshot, 'public, durable, s-maxage=300, stale-while-revalidate=3600');
  } catch (err) {
    console.warn('Stakewiz is unavailable:', err?.message);
    const saved = await recall(cache);
    if (saved) return reply(200, saved, 'public, s-maxage=60');
    return reply(503, { error: 'Validator stats are unavailable' }, 'no-store');
  }
}
