import { describe, expect, it } from 'vitest';
import { streamSample } from './stream-sample';

const good = { seconds: 10.02, fps: 59.8, targetFps: 60, width: 1920, height: 1080, bitrateKbps: 24_300.4, lossPercent: 0.12, pingMs: 21.6, jitterMs: 2, freezes: 0, codec: 'H264' };

describe('stream numbers from the browser', () => {
  it('takes a measurement as it is', () => {
    expect(streamSample(good)).toEqual({ ...good, bitrateKbps: 24_300, pingMs: 22 });
  });

  it('leaves out what is missing, but keeps the rest', () => {
    expect(streamSample({ ...good, pingMs: undefined, codec: '<script>', targetFps: 'x' })).toMatchObject({ fps: 59.8, pingMs: null, codec: null, targetFps: null });
  });

  it('drops a measurement that cannot be true', () => {
    for (const bad of [null, 'x', {}, { ...good, fps: -1 }, { ...good, fps: NaN }, { ...good, seconds: 0 }, { ...good, seconds: 4_000 }, { ...good, lossPercent: 101 }, { ...good, width: Infinity }]) expect(streamSample(bad)).toBeNull();
  });
});
