// What is known about players' internet lines: how the streams on each share it, and what it carried before.
import { createHash } from 'node:crypto';
import { LinkGroups } from './link-groups.ts';

const DAY = 24 * 3600e3;
/** A stream that reported within this time is on. */
const ON_MS = 7_000;
/** Loss from which on what arrives is what the line carries. Below, the line may simply not have been full. */
const FULL = 3;
/** A new stream starts with this part of what is left on a line we know, and works its way up. */
const START = 0.7;
const LEAST = 3_000;
/** Where a stream starts on a line nobody knows. */
const UNKNOWN = 15_000;
const MOST_LINES = 200_000;

/** The address itself is never kept, only a mark that is the same for the same line. */
export const mark = (network, salt) => createHash('sha256').update(`${salt}|${network}`).digest('base64url').slice(0, 22);

export class Lines {
  #groups = new LinkGroups();
  /** mark → { on: Map<stream, last report>, carries, at } */
  #lines = new Map();
  #sweptAt = 0;
  reports = 0;
  cuts = 0;

  constructor(salt) {
    this.salt = salt;
  }

  /** One report of a stream. Returns its share of the line; null = it has the line to itself. */
  report(network, stream, r, now) {
    this.reports++;
    this.#sweep(now);
    const line = this.#line(mark(network, this.salt));
    const was = line.on.get(stream);
    line.on.set(stream, { ...r, at: now, cap: was?.cap ?? null });
    const on = [...line.on.values()].filter((s) => now - s.at <= ON_MS);
    const arriving = on.reduce((sum, s) => sum + s.goodputKbps, 0);
    // full: it carries no more than this. Not full, but more than we thought: it carries at least this
    if (r.lossPercent >= FULL) line.full = true;
    if (r.lossPercent >= FULL) line.carries = Math.round(line.carries ? line.carries * 0.7 + arriving * 0.3 : arriving);
    else if (r.lossPercent < 0.5 && arriving > (line.carries ?? 0)) line.carries = Math.round(arriving);
    line.at = now;
    const share = this.#groups.report(network, stream, r, now);
    if (share && was?.cap && share.capKbps < was.cap) this.cuts++;
    line.on.get(stream).cap = share?.capKbps ?? null;
    return share;
  }

  /** Where a new stream on this line may start. */
  start(network, ceilingKbps, now) {
    const line = this.#lines.get(mark(network, this.salt));
    if (!line?.carries || now - line.at > DAY) return Math.min(ceilingKbps, UNKNOWN);
    const taken = [...line.on.values()].filter((s) => now - s.at <= ON_MS).reduce((sum, s) => sum + s.goodputKbps, 0);
    // a line that was only ever seen with quiet pictures isn't slow: never start lower for that than on an unknown one
    const known = line.on.size && taken >= line.carries ? line.carries / (line.on.size + 1) : line.carries - taken;
    const from = Math.round(known * START);
    return Math.max(LEAST, Math.min(ceilingKbps, line.full ? from : Math.max(from, UNKNOWN)));
  }

  gone(network, stream) {
    this.#lines.get(mark(network, this.salt))?.on.delete(stream);
  }

  #line(key) {
    let line = this.#lines.get(key);
    if (!line) this.#lines.set(key, (line = { on: new Map(), carries: null, full: false, at: 0 }));
    return line;
  }

  #sweep(now) {
    if (now - this.#sweptAt < ON_MS) return;
    this.#sweptAt = now;
    for (const [key, line] of this.#lines) {
      for (const [id, s] of line.on) if (now - s.at > ON_MS) line.on.delete(id);
      if (!line.on.size && now - line.at > DAY) this.#lines.delete(key);
    }
    // far more than players: somebody makes them up. The ones nobody is on go first
    if (this.#lines.size > MOST_LINES) for (const [key, line] of this.#lines) if (!line.on.size && this.#lines.delete(key) && this.#lines.size <= MOST_LINES) break;
  }

  numbers(now) {
    const on = [...this.#lines.values()].map((l) => [...l.on.values()].filter((s) => now - s.at <= ON_MS)).filter((l) => l.length);
    const streams = on.flat();
    return {
      streams: streams.length,
      linesShared: on.filter((l) => l.length > 1).length,
      streamsLimited: streams.filter((s) => s.cap).length,
      streamsLossy: streams.filter((s) => s.lossPercent >= FULL).length,
      goodputKbps: streams.reduce((sum, s) => sum + s.goodputKbps, 0),
      linesKnown: this.#lines.size,
      reports: this.reports,
      cuts: this.cuts,
    };
  }
}
