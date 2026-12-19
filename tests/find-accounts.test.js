import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createAsker, findAccounts, sharedRest } from '../netlify/lib/find-accounts.mjs';
import { FIND_ACCOUNTS_URL, createRests, findAccountsViaRelay, parseRetryAfter, requirePubkeys, restingTransport } from '../src/modules/rpc-accounts.js';

const WALLET = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const STAKE_A = '6cvBCfFXugkTqgSFVPvzhoWaLbhHWvZfSsZadWP5rryR';
const STAKE_B = 'A7A4r3mXENbuoPcfgTRezHfno46SxWnoCDZp5eJfncT3';
const post = (body, headers = { origin: 'https://0node.io' }) => new Request('https://0node.io/api/find-accounts', {
  method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
});
// Like Netlify's cache: the last write wins and entries disappear when s-maxage is
// over. The strict reading: their life is counted from creation, not from delivery.
const expiringCache = (now, delay = async () => {}) => {
  const entries = new Map();
  return {
    keys: () => [...entries.keys()],
    store: {
      async match(key) {
        await delay();
        const entry = entries.get(key);
        const found = entry && entry.expires > now() ? new Response(entry.body) : undefined;
        await delay();
        return found;
      },
      async put(key, response) {
        const body = await response.text();
        const created = now();
        const seconds = Number(/s-maxage=(\d+)/.exec(response.headers.get('cache-control'))[1]);
        await delay();
        entries.set(key, { body, expires: created + seconds * 1000 });
        await delay();
      },
    },
  };
};
const never = () => { throw new Error('must not ask'); };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

describe('stake account relay', () => {
  test('asks for both authorities and merges the answers', async () => {
    const asked = [];
    const response = await findAccounts(post({ kind: 'stake-accounts', key: WALLET }), async query => {
      asked.push(query);
      return asked.length === 1 ? [STAKE_A, STAKE_B] : [STAKE_B];
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ pubkeys: [STAKE_A, STAKE_B] });
    expect(asked.map(([, config]) => config.filters[1].memcmp)).toEqual([
      { offset: 12n, bytes: WALLET, encoding: 'base58' },
      { offset: 44n, bytes: WALLET, encoding: 'base58' },
    ]);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toStartWith('application/json');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('other sites and tools without an Origin are refused', async () => {
    for (const headers of [{}, { origin: 'https://evil.example' }, { origin: 'null' }, { origin: 'https://0node.io.evil.example' }]) {
      expect((await findAccounts(post({ kind: 'stake-accounts', key: WALLET }, headers), never)).status).toBe(403);
    }
  });

  test('anything but a known kind and one address is refused before any lookup', async () => {
    const bad = ['', '{', 'null', '[]', { kind: 'stake-accounts' }, { kind: 'stake-accounts', key: 'x' }, { kind: 'stake-accounts', key: [WALLET] },
      { kind: 'constructor', key: WALLET }, { kind: '__proto__', key: WALLET }, { kind: 'getBalance', key: WALLET }, { key: WALLET },
      { kind: 'stake-accounts', key: `${WALLET}"` }, { kind: 'stake-accounts', key: WALLET, pad: 'x'.repeat(200) }];
    for (const body of bad) expect((await findAccounts(post(body), never)).status).toBe(400);
  });

  test('a failed lookup is an error, never an empty list, and the address is not logged', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const response = await findAccounts(post({ kind: 'stake-accounts', key: WALLET }), async () => { throw new Error('HTTP 429'); });
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty('pubkeys');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(WALLET);
    warn.mockRestore();
  });

  test('a malformed answer is an error, never a shorter or empty list', async () => {
    for (const answer of [[undefined], ['broken'], [STAKE_A, undefined, '<img src=x onerror=alert(1)>']]) {
      expect((await findAccounts(post({ kind: 'stake-accounts', key: WALLET }), async () => answer)).status).toBe(503);
      expect(() => requirePubkeys(answer)).toThrow();
    }
    globalThis.fetch = async () => Response.json({ result: [{ account: {} }] });
    expect((await findAccounts(post({ kind: 'stake-accounts', key: WALLET }), createAsker())).status).toBe(503);
    expect(requirePubkeys([])).toEqual([]); // a wallet without stakes is still a valid answer
  });

  test('one lookup costs each endpoint one query', async () => {
    const urls = [];
    globalThis.fetch = async (url, init) => { urls.push(url); expect(JSON.parse(init.body).method).toBe('getProgramAccounts'); return Response.json({ result: [] }); };
    expect((await findAccounts(post({ kind: 'stake-accounts', key: WALLET }), createAsker())).status).toBe(200);
    expect(urls.sort()).toEqual(['https://api.mainnet-beta.solana.com', 'https://api.mainnet.solana.com']);
  });

  test('an endpoint that answered 429 is left alone until its time is up', async () => {
    let time = 0;
    const urls = [];
    const limited = new Set(['https://api.mainnet.solana.com']);
    globalThis.fetch = async url => {
      urls.push(url);
      return limited.has(url) ? new Response('', { status: 429, headers: { 'retry-after': '10' } }) : Response.json({ result: [{ pubkey: STAKE_A }] });
    };
    const ask = createAsker({ now: () => time });
    expect(await ask(['program', { offset: 12n }])).toEqual([STAKE_A]); // the other one answers
    limited.add('https://api.mainnet-beta.solana.com');
    time = 2_000;
    await expect(ask(['program', {}])).rejects.toThrow('429');
    const before = urls.length;
    time = 4_000;
    const refused = await findAccounts(post({ kind: 'stake-accounts', key: WALLET }), ask);
    expect(urls.length).toBe(before); // nobody was disturbed
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe('6');
    limited.clear();
    time = 10_001;
    expect(await ask(['program', {}])).toEqual([STAKE_A]);
  });

  test('a rest is honoured in full: long, as a date, and by other instances', async () => {
    const start = Date.parse('2026-12-19T22:00:00Z');
    for (const header of ['60', 'Sat, 19 Dec 2026 22:01:00 GMT']) {
      let time = start, asked = 0;
      globalThis.fetch = async () => { asked++; return new Response('', { status: 429, headers: { 'retry-after': header } }); };
      const { store, keys } = expiringCache(() => time);
      const instance = () => createAsker({ now: () => time, shared: sharedRest(async () => store, () => time) });
      await expect(instance()(['program', {}])).rejects.toThrow();
      expect(asked).toBe(2);
      time = start + 59_000;
      const refused = await instance()(['program', {}]).catch(err => err);
      expect(asked).toBe(2);
      expect(refused.retryAfter).toBeGreaterThanOrEqual(1);
      expect(refused.retryAfter).toBeLessThanOrEqual(15); // rounded up to a whole slot
      expect(keys().join()).not.toContain(WALLET);
      time = start + 75_000;
      await instance()(['program', {}]).catch(() => {});
      expect(asked).toBe(4);
    }
  });

  test('a deadline never moves back', () => {
    let time = 0;
    const rests = createRests(() => time);
    rests.extend('a', 60_000);
    rests.extend('a', 10_000);
    rests.extend('a', 0);
    time = 59_999;
    expect(rests.left('a')).toBe(1);
    expect(rests.left('b')).toBe(0);
    time = 60_000;
    expect(rests.left('a')).toBe(0);
  });

  test('no order of parallel 429s leads to an early request', async () => {
    // Virtual clock: every delay is random, every run is reproducible by its seed.
    // Every other run has no shared cache: an instance must be right on its own too.
    for (let seed = 1; seed <= 400; seed++) {
      let state = seed, time = 0;
      const random = n => { state = (state * 48271) % 2147483647; return state % n; };
      const timers = [];
      const sleep = ms => new Promise(resolve => { timers.push({ at: time + ms, order: timers.length, resolve }); });
      const maxDelay = 40;
      const cacheWorks = seed % 2 === 0;
      const { store } = expiringCache(() => time, () => sleep(random(maxDelay)));
      const instances = Array.from({ length: 3 }, (_, id) => ({ id, ask: null }));
      const refusals = [];
      const early = [];
      let current;
      globalThis.fetch = async url => {
        const instance = current;
        for (const { by, host, at, until } of refusals) {
          if (host !== url || time >= until) continue;
          // Others learn through the cache; until it is delivered they cannot know.
          if (by === instance || (cacheWorks && time > at + 3 * maxDelay)) early.push({ seed, time, until, by, instance });
        }
        await sleep(random(60));
        if (random(10) < 4) return Response.json({ result: [{ pubkey: STAKE_A }] });
        const seconds = [10, 12, 30, 45, 60][random(5)];
        refusals.push({ by: instance, host: url, at: time, until: time + seconds * 1000 });
        return new Response('', { status: 429, headers: { 'retry-after': String(seconds) } });
      };
      const jobs = [];
      for (const instance of instances) {
        const shared = sharedRest(async () => store, () => time);
        // Mark whose request it is: set right before ask() continues into fetch.
        const ask = createAsker({ now: () => { current = instance.id; return time; }, shared: {
          left: async url => { const left = await shared.left(url); current = instance.id; return cacheWorks ? left : 0; }, extend: shared.extend } });
        for (let n = 0; n < 6; n++) jobs.push(sleep(random(4) * 8_000 + random(30)).then(() => ask(['program', {}], random(2))).catch(() => {}));
      }
      let running = true;
      const done = Promise.all(jobs).then(() => { running = false; });
      while (running) {
        await new Promise(resolve => setImmediate(resolve)); // let everything runnable run
        if (timers.length === 0) continue;
        timers.sort((a, b) => a.at - b.at || a.order - b.order);
        // Everything due at the same moment arrives together, in one tick.
        const due = timers.splice(0, timers.filter(timer => timer.at === timers[0].at).length);
        time = Math.max(time, due[0].at);
        for (const timer of due) timer.resolve();
      }
      await done;
      expect(early).toEqual([]);
    }
  }, 60_000);

  test('a refusal counts from the moment it is received', async () => {
    // The 429 and the cache answer for a parallel query arrive in one tick, 429 first.
    let refuse, cacheReady, asked = 0, reads = 0;
    const tick = () => new Promise(resolve => setImmediate(resolve));
    globalThis.fetch = (url) => {
      if (url !== 'https://api.mainnet.solana.com') return Promise.reject(new Error('offline'));
      const answer = () => new Response('', { status: 429, headers: { 'retry-after': '60' } });
      return ++asked === 1 ? new Promise((resolve) => { refuse = () => resolve(answer()); }) : Promise.resolve(answer());
    };
    const ask = createAsker({ shared: {
      left: () => (++reads === 2 ? new Promise((resolve) => { cacheReady = () => resolve(0); }) : Promise.resolve(0)),
      extend: async () => {},
    } });
    const first = ask(['program', {}]).catch(() => {});
    await tick();
    const second = ask(['program', {}]).catch(() => {});
    await tick();
    refuse();
    cacheReady();
    await Promise.all([first, second]);
    expect(asked).toBe(1);
  });

  test('the shared cache can only lengthen a rest, in any order of writes', async () => {
    const DAY = 86_400_000;
    for (let seed = 1; seed <= 300; seed++) {
      let state = seed, time = 1_797_700_000_000 + seed * 777;
      const random = (n) => { state = (state * 48271) % 2147483647; return state % n; };
      const { store } = expiringCache(() => time);
      const held = [];
      // Writes are delivered late and out of order.
      const late = { ...store, put: (key, response) => { held.push({ key, response, created: time }); return Promise.resolve(); } };
      const deadlines = [];
      for (let n = 0; n < 4; n++) {
        const ms = [10_000, 12_500, 45_000, 60_000, 7 * 60_000, 3 * DAY, 30 * DAY, 400 * DAY][random(8)];
        deadlines.push(time + ms);
        await sharedRest(async () => late, () => time).extend('https://api.mainnet.solana.com', ms);
        time += random(4_000);
      }
      const delivered = time;
      while (held.length > 0) {
        const { key, response, created } = held.splice(random(held.length), 1)[0];
        time = created; // life counted from creation
        await store.put(key, response);
      }
      time = delivered;
      const longest = Math.max(...deadlines);
      for (const at of [delivered, delivered + (longest - delivered) / 3, longest - 1].filter(at => at >= delivered && at < delivered + 300 * DAY)) {
        time = Math.floor(at);
        const left = await sharedRest(async () => store, () => time).left('https://api.mainnet.solana.com');
        expect({ seed, enough: left >= longest - time }).toEqual({ seed, enough: true });
      }
    }
  });

  test('one call stays within Netlify cache limits and waits for its writes', async () => {
    for (const seconds of ['10', '12', '60', '72', '3600']) {
      const { store } = expiringCache(Date.now);
      let writes = 0, reads = 0, pending = 0;
      const counted = {
        match: (key) => { reads++; return store.match(key); },
        async put(key, response) {
          writes++;
          pending++;
          await new Promise(resolve => setTimeout(resolve, writes % 3));
          await store.put(key, response);
          pending--;
        },
      };
      let delay = 0;
      globalThis.fetch = async () => {
        await new Promise(resolve => setTimeout(resolve, delay++ % 2 ? 8 : 0));
        return new Response('', { status: 429, headers: { 'retry-after': seconds } });
      };
      const request = post({ kind: 'stake-accounts', key: WALLET });
      const response = await findAccounts(request, createAsker({ shared: sharedRest(async () => counted) }));
      expect(response.status).toBe(503);
      expect(Number(response.headers.get('retry-after'))).toBeGreaterThanOrEqual(Number(seconds) - 1);
      expect(pending).toBe(0);
      expect(writes).toBeLessThanOrEqual(20);
      expect(reads).toBeLessThanOrEqual(100);
    }
  });

  test('a rest of a few seconds is not stretched much for other instances', async () => {
    let time = 1_797_700_000_123;
    const { store } = expiringCache(() => time);
    const rest = sharedRest(async () => store, () => time);
    await rest.extend('https://api.mainnet.solana.com', 10_000);
    expect(await rest.left('https://api.mainnet.solana.com')).toBeLessThanOrEqual(13_000);
    expect(await rest.left('https://api.mainnet-beta.solana.com')).toBe(0);
    time += 13_001;
    expect(await rest.left('https://api.mainnet.solana.com')).toBe(0);
  });

  test('no page request reaches an RPC endpoint during its rest', async () => {
    let time = 0, sent = 0;
    const refusal = header => Object.assign(new Error('HTTP 429'), { context: { statusCode: 429, headers: new Headers(header ? { 'retry-after': header } : {}) } });
    const answers = [refusal('60'), refusal('10')];
    const rests = createRests(() => time);
    const send = restingTransport('rpc', async () => { sent++; const answer = answers.shift(); if (answer) throw answer; return 'ok'; }, rests);
    await Promise.allSettled([send(), send()]);
    expect(sent).toBe(2);
    time = 59_999;
    await expect(send()).rejects.toThrow('HTTP 429');
    expect(sent).toBe(2);
    time = 60_000;
    expect(await send()).toBe('ok');
    answers.push(refusal(null)); // no term named: nothing to wait for, callers back off as usual
    await expect(send()).rejects.toThrow('HTTP 429');
    expect(await send()).toBe('ok');
  });

  test('a broken shared cache does not stop lookups', async () => {
    const broken = sharedRest(async () => { throw new Error('no cache'); });
    globalThis.fetch = async () => Response.json({ result: [{ pubkey: STAKE_A }] });
    expect(await createAsker({ shared: broken })(['program', {}])).toEqual([STAKE_A]);
  });

  test('Retry-After is read as seconds or a date', () => {
    const now = Date.parse('2026-12-19T22:00:00Z');
    expect(parseRetryAfter('120', now)).toBe(120_000);
    expect(parseRetryAfter('Sat, 19 Dec 2026 22:00:30 GMT', now)).toBe(30_000);
    expect(parseRetryAfter('Sat, 19 Dec 2026 21:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('10.5', now)).toBe(10_500);
    for (const bad of [null, undefined, '', 'soon']) expect(parseRetryAfter(bad, now)).toBeNull();
  });

  test('an RPC error without a result is a failure and leaks no details', async () => {
    globalThis.fetch = async () => Response.json({ error: { code: -32005, message: 'secret detail' } });
    await expect(createAsker()(['program', {}])).rejects.toThrow('RPC error -32005');
  });

  test('the page sends the address in the body only and rejects broken answers', async () => {
    let seen;
    globalThis.fetch = async (url, init) => { seen = { url, init }; return Response.json({ pubkeys: [STAKE_A] }); };
    expect(await findAccountsViaRelay('stake-accounts', WALLET)).toEqual([STAKE_A]);
    expect(seen.url).toBe(FIND_ACCOUNTS_URL);
    expect(seen.url).not.toContain(WALLET);
    for (const answer of [new Response('<html>'), Response.json({}), Response.json({ pubkeys: [STAKE_A, 'bad'] }), Response.json({ pubkeys: 'bad' }), new Response('{}', { status: 503 })]) {
      globalThis.fetch = async () => answer;
      await expect(findAccountsViaRelay('stake-accounts', WALLET)).rejects.toThrow();
    }
    globalThis.fetch = async () => new Response('{}', { status: 503, headers: { 'retry-after': '60' } });
    expect((await findAccountsViaRelay('stake-accounts', WALLET).catch(err => err)).retryAfterMs).toBe(60_000);
  });

  test('the function serves the path the page asks, for POST only, with a limit', async () => {
    const { config } = await import('../netlify/functions/find-accounts.mjs');
    expect(config.path).toBe(FIND_ACCOUNTS_URL);
    expect(config.method).toBe('POST');
    expect(config.rateLimit.windowLimit).toBeGreaterThan(0);
  });
});
