import { describe, expect, it } from 'vitest';
import { clockJump, crashCode, gameMismatch, metricGapSeconds } from './facts';

describe('crashes', () => {
  it('tells a crash from a program that was closed', () => {
    expect(crashCode(-1073741819)).toBe('0xC0000005'); // access violation
    expect(crashCode(0xe0434352)).toBe('0xE0434352'); // .NET exception
    expect(crashCode(0)).toBeNull();
    expect(crashCode(1)).toBeNull(); // the program's own choice
    expect(crashCode(-1)).toBeNull(); // closed by a launcher or Task Manager
  });
});

describe('tamper facts', () => {
  const now = Date.parse('2026-12-24T12:00:00.000Z');

  it('records a clock that is minutes off, and ignores a small delay', () => {
    expect(clockJump('2026-12-24T12:00:30.000Z', now, null)).toBeNull();
    expect(clockJump('2026-12-24T12:05:00.000Z', now, null)?.skewed).toBe(true);
    expect(clockJump('not-a-time', now, null)).toBeNull();
    expect(clockJump(null, now, null)).toBeNull();
  });

  it('records a report that moved backwards', () => {
    expect(clockJump('2026-12-24T11:59:00.000Z', now, Date.parse('2026-12-24T11:59:50.000Z'))?.backwards).toBe(true);
  });

  it('records a metric gap only after a sample that belonged to this session', () => {
    const running = new Date(now - 10 * 60_000);
    expect(metricGapSeconds(null, new Date(now), running)).toBeNull();
    expect(metricGapSeconds(new Date(now - 30_000), new Date(now), running)).toBeNull();
    expect(metricGapSeconds(new Date(now - 120_000), new Date(now), running)).toBe(120);
    expect(metricGapSeconds(new Date(now - 10 * 60_000), new Date(now), new Date(now - 30_000))).toBeNull();
  });

  it('calls a mismatch only when the stored program and the reported one both exist and differ', () => {
    expect(gameMismatch(null, 'SOTTR', 'D:\\Games\\SOTTR.exe')).toBe(false);
    expect(gameMismatch('SOTTR.exe', 'SOTTR', 'D:\\Games\\SOTTR.exe')).toBe(false);
    expect(gameMismatch('SOTTR.exe', 'notepad', 'C:\\Windows\\notepad.exe')).toBe(true);
    expect(gameMismatch('SOTTR.exe', '', '')).toBe(false);
  });
});
