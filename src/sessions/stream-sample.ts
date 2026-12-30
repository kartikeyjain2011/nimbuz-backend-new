/** What arrived at the player's screen between two check-ins. */
export type StreamNumbers = {
  seconds: number;
  fps: number;
  targetFps: number | null;
  width: number;
  height: number;
  bitrateKbps: number;
  lossPercent: number;
  pingMs: number | null;
  jitterMs: number | null;
  freezes: number;
  codec: string | null;
};

const number = (v: unknown, min: number, max: number) => (typeof v === 'number' && v >= min && v <= max ? v : null);
const whole = (v: unknown, min: number, max: number) => {
  const n = number(v, min, max);
  return n === null ? null : Math.round(n);
};

/** Reads the numbers a browser sent. Null if the ones that make a measurement are missing or impossible. */
export function streamSample(raw: unknown): StreamNumbers | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  // a tab that was asleep reports a long interval once; more than two minutes says nothing about how it was to play
  const seconds = number(r.seconds, 1, 120);
  const fps = number(r.fps, 0, 500);
  const width = whole(r.width, 16, 16_384);
  const height = whole(r.height, 16, 16_384);
  const bitrateKbps = whole(r.bitrateKbps, 0, 1_000_000);
  const lossPercent = number(r.lossPercent, 0, 100);
  if (seconds === null || fps === null || width === null || height === null || bitrateKbps === null || lossPercent === null) return null;
  return {
    seconds,
    fps,
    width,
    height,
    bitrateKbps,
    lossPercent,
    targetFps: whole(r.targetFps, 1, 500),
    pingMs: whole(r.pingMs, 0, 60_000),
    jitterMs: whole(r.jitterMs, 0, 60_000),
    freezes: whole(r.freezes, 0, 10_000) ?? 0,
    codec: typeof r.codec === 'string' && /^[\w./-]{1,20}$/.test(r.codec) ? r.codec : null,
  };
}
