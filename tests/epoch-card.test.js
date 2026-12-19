import { describe, expect, test } from 'bun:test';
import { epochProgress, formatEpochLeft } from '../src/modules/epoch-card.js';

const MINUTE = 60_000;

describe('epoch card', () => {
  test('time left is rounded to a readable unit', () => {
    expect(formatEpochLeft(18.2 * 60 * MINUTE)).toBe('about 18 h left');
    expect(formatEpochLeft(60 * MINUTE)).toBe('about 1 h left');
    expect(formatEpochLeft(59 * MINUTE)).toBe('about 59 min left');
    expect(formatEpochLeft(10_000)).toBe('ending now');
    expect(formatEpochLeft(-5 * MINUTE)).toBe('ending now');
  });

  test('progress starts at the measured share and reaches 100% at the end', () => {
    const epoch = { slotIndex: 108_000n, slotsInEpoch: 432_000n, fetchedAt: 1_000, endsAt: 1_000 + 60 * MINUTE };
    expect(epochProgress(epoch, 1_000)).toBe(25);
    expect(epochProgress(epoch, 1_000 + 30 * MINUTE)).toBe(62.5);
    expect(epochProgress(epoch, 1_000 + 60 * MINUTE)).toBe(100);
    expect(epochProgress(epoch, 1_000 + 900 * MINUTE)).toBe(100);
    expect(epochProgress(epoch, 0)).toBe(25);
  });

  test('broken input never produces NaN', () => {
    expect(epochProgress({ slotIndex: 0n, slotsInEpoch: 0n, fetchedAt: 0, endsAt: 1 }, 0)).toBe(100);
    expect(epochProgress({ slotIndex: 1n, slotsInEpoch: 2n, fetchedAt: 5, endsAt: 5 }, 5)).toBe(100);
  });
});
