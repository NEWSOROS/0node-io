import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { askUpstreams, findAccounts } from '../netlify/lib/find-accounts.mjs';
import { FIND_ACCOUNTS_URL, findAccountsViaRelay } from '../src/modules/rpc-accounts.js';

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

  test('malformed upstream entries never reach the page', async () => {
    const response = await findAccounts(post({ kind: 'validator-info', key: WALLET }), async () => [STAKE_A, undefined, '<img src=x onerror=alert(1)>']);
    expect(await response.json()).toEqual({ pubkeys: [STAKE_A] });
  });

  test('tries the other endpoint, then both again after a pause', async () => {
    const urls = [];
    let pauses = 0;
    globalThis.fetch = async (url, init) => {
      urls.push(url);
      expect(JSON.parse(init.body).method).toBe('getProgramAccounts');
      return urls.length < 4 ? new Response('', { status: 429 }) : Response.json({ result: [{ pubkey: STAKE_A }] });
    };
    expect(await askUpstreams(['program', { offset: 12n }], { pause: async () => { pauses++; } })).toEqual([STAKE_A]);
    expect(new Set(urls.slice(0, 2)).size).toBe(2);
    expect(urls.every(url => /^https:\/\/api\.mainnet(-beta)?\.solana\.com$/.test(url))).toBe(true);
    expect(pauses).toBe(1);
  });

  test('an RPC error without a result is a failure', async () => {
    globalThis.fetch = async () => Response.json({ error: { code: -32005, message: 'secret detail' } });
    await expect(askUpstreams(['program', {}], { pause: async () => {} })).rejects.toThrow('RPC error -32005');
  });

  test('the page sends the address in the body only and rejects broken answers', async () => {
    let seen;
    globalThis.fetch = async (url, init) => { seen = { url, init }; return Response.json({ pubkeys: [STAKE_A, 'bad'] }); };
    expect(await findAccountsViaRelay('stake-accounts', WALLET)).toEqual([STAKE_A]);
    expect(seen.url).toBe(FIND_ACCOUNTS_URL);
    expect(seen.url).not.toContain(WALLET);
    for (const answer of [new Response('<html>'), Response.json({}), new Response('{}', { status: 503 })]) {
      globalThis.fetch = async () => answer;
      await expect(findAccountsViaRelay('stake-accounts', WALLET)).rejects.toThrow();
    }
  });

  test('the function serves the path the page asks, for POST only, with a limit', async () => {
    const { config } = await import('../netlify/functions/find-accounts.mjs');
    expect(config.path).toBe(FIND_ACCOUNTS_URL);
    expect(config.method).toBe('POST');
    expect(config.rateLimit.windowLimit).toBeGreaterThan(0);
  });
});
