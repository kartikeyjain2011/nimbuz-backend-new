import { describe, expect, it } from 'vitest';
import { monthKey, monthWindow, playedSeconds } from './usage.service';

describe('monthKey', () => {
  it('labels the IST month', () => {
    expect(monthKey(monthWindow(new Date('2026-12-31T20:00:00Z')).start)).toBe('2027-01'); // 1 Jan 01:30 IST
    expect(monthKey(monthWindow(new Date('2026-12-10T08:00:00Z')).start)).toBe('2026-12');
  });
});

describe('monthly hours window (IST)', () => {
  it('resets at midnight IST on the 1st, not UTC', () => {
    // 31 Dec 2026, 20:00 UTC = 1 Jan 2027, 01:30 IST → January
    const { start, end } = monthWindow(new Date('2026-12-31T20:00:00Z'));
    expect(start.toISOString()).toBe('2026-12-31T18:30:00.000Z'); // 1 Jan 00:00 IST
    expect(end.toISOString()).toBe('2027-01-31T18:30:00.000Z'); // 1 Feb 00:00 IST
  });

  it('mid-month', () => {
    const { start, end } = monthWindow(new Date('2026-12-10T08:00:00Z'));
    expect(start.toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(end.toISOString()).toBe('2026-12-31T18:30:00.000Z');
  });
});

describe('playedSeconds', () => {
  const from = new Date('2026-12-01T00:00:00Z');
  const now = new Date('2026-12-10T12:00:00Z');

  it('counts from runningAt (boot time is free) to the end', () => {
    expect(playedSeconds({ runningAt: new Date('2026-12-05T10:00:00Z'), endedAt: new Date('2026-12-05T11:30:00Z') }, from, now)).toBe(5400);
  });

  it('a live session counts up to now', () => {
    expect(playedSeconds({ runningAt: new Date('2026-12-10T11:00:00Z'), endedAt: null }, from, now)).toBe(3600);
  });

  it('only the part inside this month counts for a session spanning the reset', () => {
    expect(playedSeconds({ runningAt: new Date('2026-11-30T23:00:00Z'), endedAt: new Date('2026-12-01T01:00:00Z') }, from, now)).toBe(3600);
  });

  it('a session that never started (failed to boot) costs nothing', () => {
    expect(playedSeconds({ runningAt: null, endedAt: new Date('2026-12-05T10:05:00Z') }, from, now)).toBe(0);
  });
});
