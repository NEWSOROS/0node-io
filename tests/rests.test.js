import { afterEach, describe, expect, test } from 'bun:test';
import { createRests, parseRetryAfter, restingFetch, restingTransport } from '../src/modules/rests.js';
import { fetchRelay, fetchStakewiz } from '../src/modules/validator-stats.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const refusal = (status, term) => new Response('{}', { status, headers: term === null ? {} : { 'retry-after': term } });

describe('Retry-After', () => {
  test('is read as seconds or a date', () => {
    const now = Date.parse('2026-12-19T22:00:00Z');
    expect(parseRetryAfter('120', now)).toBe(120_000);
    expect(parseRetryAfter('10.5', now)).toBe(10_500);
    expect(parseRetryAfter('Sat, 19 Dec 2026 22:00:30 GMT', now)).toBe(30_000);
    expect(parseRetryAfter('Sat, 19 Dec 2026 21:00:00 GMT', now)).toBe(0);
    for (const bad of [null, undefined, '', 'soon']) expect(parseRetryAfter(bad, now)).toBeNull();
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

  test('any failed answer may name a term', async () => {
    for (const status of [429, 503, 500, 502, 504, 403]) {
      let time = 0, asked = 0;
      const rests = createRests(() => time);
      globalThis.fetch = async () => { asked++; return refusal(status, '60'); };
      expect((await restingFetch('https://a.example/', {}, rests)).status).toBe(status);
      time = 59_999;
      await expect(restingFetch('https://a.example/', {}, rests)).rejects.toThrow('Not asking for another 1 s');
      expect(asked).toBe(1);
      await restingFetch('https://b.example/', {}, rests); // others are not affected
      time = 60_000;
      await restingFetch('https://a.example/', {}, rests);
      expect(asked).toBe(3);
    }
  });

  test('without a term only a 429 gets the default one', async () => {
    const rests = createRests(() => 0);
    globalThis.fetch = async () => refusal(503, null);
    await restingFetch('u', {}, rests, 10_000);
    expect(rests.left('u')).toBe(0);
    globalThis.fetch = async () => refusal(429, null);
    await restingFetch('u', {}, rests, 10_000);
    expect(rests.left('u')).toBe(10_000);
    globalThis.fetch = async () => new Response('{}', { headers: { 'retry-after': '99' } });
    await restingFetch('v', {}, rests, 10_000);
    expect(rests.left('v')).toBe(0); // a good answer closes nothing
  });

  test('no page request reaches an RPC endpoint during its rest', async () => {
    for (const status of [429, 503, 502]) {
      let time = 0, sent = 0;
      const failure = term => Object.assign(new Error(`HTTP ${status}`), { context: { statusCode: status, headers: refusal(status, term).headers } });
      const answers = [failure('60'), failure('10')];
      const send = restingTransport('rpc', async () => { sent++; const answer = answers.shift(); if (answer) throw answer; return 'ok'; }, createRests(() => time));
      await Promise.allSettled([send(), send()]);
      expect(sent).toBe(2);
      time = 59_999;
      await expect(send()).rejects.toThrow(`HTTP ${status}`);
      expect(sent).toBe(2);
      time = 60_000;
      expect(await send()).toBe('ok');
      answers.push(failure(null), new Error('offline')); // no term: callers back off as usual
      await expect(send()).rejects.toThrow(`HTTP ${status}`);
      await expect(send()).rejects.toThrow('offline');
      expect(await send()).toBe('ok');
    }
  });

  test('metrics respect it too, from Stakewiz and from our relay', async () => {
    for (const load of [fetchStakewiz, fetchRelay]) {
      let time = 0, asked = 0;
      const rests = createRests(() => time);
      globalThis.fetch = async () => { asked++; return refusal(503, '300'); };
      await expect(load(1_000, rests)).rejects.toThrow('503');
      time = 299_000;
      await expect(load(1_000, rests)).rejects.toThrow('Not asking');
      expect(asked).toBe(1);
    }
  });
});
