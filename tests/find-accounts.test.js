import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createAsker, findAccounts, sharedRest } from '../netlify/lib/find-accounts.mjs';
import { FIND_ACCOUNTS_URL, findAccountsViaRelay, parseRetryAfter, requirePubkeys } from '../src/modules/rpc-accounts.js';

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
      const cache = new Map();
      const store = { match: async key => cache.get(key)?.clone(), put: async (key, response) => { cache.set(key, response); } };
      const instance = () => createAsker({ now: () => time, shared: sharedRest(async () => store) });
      await expect(instance()(['program', {}])).rejects.toThrow();
      expect(asked).toBe(2);
      time = start + 59_000;
      const refused = await instance()(['program', {}]).catch(err => err);
      expect(asked).toBe(2);
      expect(refused.retryAfter).toBe(1);
      expect([...cache.keys()].join()).not.toContain(WALLET);
      time = start + 60_001;
      await instance()(['program', {}]).catch(() => {});
      expect(asked).toBe(4);
    }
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
