import { describe, expect, it } from 'vitest';
import { choosesPicture, pixels, startFps, startResolution } from './plans';

describe('the picture a plan gets', () => {
  it('is fixed on Standard and the trial, whatever is asked for', () => {
    for (const plan of ['standard', 'basic', 'trial'] as const) {
      expect(choosesPicture(plan)).toBe(false);
      for (const asked of ['2160p', '720p', undefined]) expect(startResolution(asked, plan)).toBe('1080p');
      for (const fps of [240, 30, undefined]) expect(startFps(fps, plan)).toBe(60);
    }
  });

  it('is the choice of a Performance player, up to the plan', () => {
    expect(choosesPicture('performance')).toBe(true);
    expect([startResolution('1440p', 'performance'), startFps(120, 'performance')]).toEqual(['1440p', 120]);
    expect([startResolution(undefined, 'performance'), startFps(999, 'performance')]).toEqual(['2160p', 240]);
  });

  it('is known to the display in pixels', () => {
    expect([pixels('1080p'), pixels('1440p'), pixels('2160p')]).toEqual([{ width: 1920, height: 1080 }, { width: 2560, height: 1440 }, { width: 3840, height: 2160 }]);
  });
});
