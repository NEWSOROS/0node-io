import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createAsker, findAccounts } from '../netlify/lib/find-accounts.mjs';
import { FIND_ACCOUNTS_URL, createRests, findAccountsViaRelay, parseRetryAfter, requirePubkeys, restingTransport } from '../src/modules/rpc-accounts.js';

const WALLET = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const STAKE_A = '6cvBCfFXugkTqgSFVPvzhoWaLbhHWvZfSsZadWP5rryR';
const STAKE_B = 'A7A4r3mXENbuoPcfgTRezHfno46SxWnoCDZp5eJfncT3';
const post = (body, headers = { origin: 'https://0node.io' }) => new Request('https://0node.io/api/find-accounts', {
  method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
});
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
    const ask = createAsker(() => time);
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

  test('a rest is honoured in full, however long, in seconds or as a date', async () => {
    const start = Date.parse('2026-12-19T22:00:00Z');
    const YEARS_3 = 3 * 365 * 86_400;
    for (const [header, seconds] of [['60', 60], ['Sat, 19 Dec 2026 22:01:00 GMT', 60], [String(YEARS_3), YEARS_3]]) {
      let time = start, asked = 0;
      globalThis.fetch = async () => { asked++; return new Response('', { status: 429, headers: { 'retry-after': header } }); };
      const ask = createAsker(() => time);
      await expect(ask(['program', {}])).rejects.toThrow('429');
      expect(asked).toBe(2);
      time = start + seconds * 1000 - 1;
      const refused = await ask(['program', {}]).catch(err => err);
      expect(asked).toBe(2);
      expect(refused.retryAfter).toBe(1);
      time = start + seconds * 1000;
      await ask(['program', {}]).catch(() => {});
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
    for (let seed = 1; seed <= 600; seed++) {
      let state = seed, time = 0;
      const random = (n) => { state = (state * 48271) % 2147483647; return state % n; };
      const timers = [];
      const sleep = ms => new Promise((resolve) => { timers.push({ at: time + ms, order: timers.length, resolve }); });
      const refusals = [];
      const early = [];
      globalThis.fetch = (url) => {
        for (const { host, until } of refusals) if (host === url && time < until) early.push({ seed, time, until });
        return new Promise((resolve, reject) => {
          sleep(random(60)).then(() => {
            const kind = random(10);
            if (kind < 3) return resolve(Response.json({ result: [{ pubkey: STAKE_A }] }));
            if (kind < 5) return reject(new Error('offline'));
            const seconds = [10, 12, 30, 45, 60][random(5)];
            const until = time + seconds * 1000;
            resolve(new Response('', { status: 429, headers: { 'retry-after': String(seconds) } }));
            // Counts from the first step in which the code can know: right after the
            // continuation of its `await fetch()`, which resolve() has just queued.
            queueMicrotask(() => refusals.push({ host: url, until }));
          });
        });
      };
      const ask = createAsker(() => time);
      const jobs = Array.from({ length: 14 }, () => sleep(random(6) * 8_000 + random(30)).then(() => ask(['program', {}], random(2))).catch(() => {}));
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
    // In one tick: the first endpoint refuses query A, then the second endpoint fails
    // for query B, which would go on to the first one.
    let refuse, fail, asked = 0;
    globalThis.fetch = (url) => {
      if (url !== 'https://api.mainnet.solana.com') return new Promise((_, reject) => { fail = () => reject(new Error('offline')); });
      asked++;
      const refusal = new Response('', { status: 429, headers: { 'retry-after': '60' } });
      return new Promise((resolve) => { refuse = () => resolve(refusal); });
    };
    const ask = createAsker();
    const first = ask(['program', {}], 0).catch(() => {});
    const second = ask(['program', {}], 1).catch(() => {});
    refuse();
    fail();
    const failSecond = fail;
    await new Promise(resolve => setImmediate(resolve));
    if (fail !== failSecond) fail(); // query A went on to the second endpoint
    await Promise.all([first, second]);
    expect(asked).toBe(1);
  });

  test('the longest wait of a failed lookup is passed on', async () => {
    for (const waits of [[20, 5], [5, 20], [undefined, 20], [20, undefined]]) {
      const response = await findAccounts(post({ kind: 'stake-accounts', key: WALLET }), async (_, index) => {
        throw Object.assign(new Error('HTTP 429'), { retryAfter: waits[index] });
      });
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('20');
    }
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
