import { describe, expect, it } from 'vitest';
import { activePlan } from './plans';

const future = new Date(Date.now() + 86_400_000);
const past = new Date(Date.now() - 86_400_000);

describe('activePlan — only paid cycles can play', () => {
  it('grants play for an active (charged) subscription', () => {
    expect(activePlan({ plan: 'pro', status: 'active', currentEnd: future })).toBe('pro');
  });

  it('never grants play before the first charge, or after a failed renewal', () => {
    for (const status of ['created', 'authenticated', 'halted', 'expired']) {
      expect(activePlan({ plan: 'pro', status, currentEnd: future })).toBeNull();
    }
  });

  it('keeps access until the end of an already-paid cycle after cancelling or while a renewal retries', () => {
    expect(activePlan({ plan: 'basic', status: 'cancelled', currentEnd: future })).toBe('basic');
    expect(activePlan({ plan: 'basic', status: 'pending', currentEnd: future })).toBe('basic');
    expect(activePlan({ plan: 'basic', status: 'cancelled', currentEnd: past })).toBeNull();
    expect(activePlan({ plan: 'basic', status: 'pending', currentEnd: null })).toBeNull();
  });

  it('no subscription, no play', () => {
    expect(activePlan(null)).toBeNull();
  });
});
