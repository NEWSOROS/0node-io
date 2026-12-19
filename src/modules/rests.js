// Retry-After: when a server says "not before", nobody here asks before. Every
// outgoing request of the page and of the Netlify functions goes through
// restingFetch() or restingTransport(); tests forbid a bare fetch() elsewhere.
//
// Any failed answer may name a term (429, 503 and others), in seconds or as a date.

// Retry-After in ms. null when absent or unusable.
export function parseRetryAfter(header, now = Date.now()) {
  const text = header?.trim();
  if (!text) return null;
  const ms = /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

// Who asked to be left alone and until when. A deadline can only move forward, so
// parallel answers may arrive in any order. All methods are synchronous: do not put
// an await between reading a deadline and acting on it.
export function createRests(now = Date.now) {
  const until = new Map();
  const extend = (key, ms) => { until.set(key, Math.max(until.get(key) ?? 0, now() + ms)); };
  return {
    extend,
    left: key => Math.max(0, (until.get(key) ?? 0) - now()),
    // Takes the term from the headers of a failed answer. Returns it in ms, 0 if none.
    note(key, headers, fallbackMs = 0) {
      const ms = parseRetryAfter(headers?.get?.('retry-after'), now()) || fallbackMs;
      if (ms > 0) extend(key, ms);
      return ms;
    },
  };
}

// fetch() that never asks `url` during its rest. A 429 without a term gets
// `unnamedRestMs`.
export async function restingFetch(url, init, rests, unnamedRestMs = 0) {
  const left = rests.left(url);
  if (left > 0) throw new Error(`Not asking for another ${Math.ceil(left / 1000)} s, as the server told us`);
  const response = await fetch(url, init);
  // First thing after the answer: parallel requests look at the deadline right away.
  if (!response.ok) rests.note(url, response.headers, response.status === 429 ? unnamedRestMs : 0);
  return response;
}

// The same for a kit RPC transport. During the rest callers get the refusal the
// endpoint already gave, so to them it looks like asking and being refused again.
export function restingTransport(url, send, rests) {
  let refusal = null;
  return async (request) => {
    if (refusal && rests.left(url) > 0) throw refusal;
    try {
      return await send(request);
    } catch (err) {
      // Only HTTP errors carry headers.
      if (rests.note(url, err?.context?.headers) > 0) refusal = err;
      throw err;
    }
  };
}
