import type { ThrottlerStorage } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import type { RedisService } from './redis.service';

/** Who used this part of a limit at one copy of the API is counted together with the others. With three copies nobody gets past that unseen. */
const ALONE = 1 / 3;
/** From then on the copies compare after every twentieth of the limit. */
const STEP = 1 / 20;

type Count = {
  /** when this minute (or whatever the limit is for) is over: the same moment at every copy */
  ends: number;
  /** counted here, and how much of it the others have been told */
  mine: number;
  told: number;
  /** counted by the other copies, as far as we have heard */
  others: number;
  blockedUntil: number;
  comparing: boolean;
};

/**
 * Rate limits for all copies of the API together, and nobody waits for them. Every copy counts for itself and decides at once.
 * Only for somebody who has used up a third of a limit here, it tells Redis in the background what it counted and hears what
 * all of them counted. Everybody else, nearly all of our traffic, costs nothing at Upstash, which charges by the command.
 *
 * Without Redis each copy goes on alone: a limit then counts per copy. It never blocks anybody too early, only too late.
 */
export class SharedRateLimit implements ThrottlerStorage {
  private readonly counts = new Map<string, Count>();

  constructor(private readonly redis: Pick<RedisService, 'attempt' | 'key' | 'blind' | 'there'>) {
    setInterval(() => this.forget(), 60_000).unref();
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- the library wants a promise; there is nothing to wait for, and that is the point
  async increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string): Promise<ThrottlerStorageRecord> {
    const now = Date.now(), name = `${throttlerName}:${key}`, seconds = (ms: number) => Math.ceil(Math.max(0, ms) / 1000);
    let c = this.counts.get(name);
    if (!c || (c.ends <= now && c.blockedUntil <= now)) this.counts.set(name, (c = { ends: (Math.floor(now / ttl) + 1) * ttl, mine: 0, told: 0, others: 0, blockedUntil: 0, comparing: false }));
    if (c.blockedUntil > now) return { totalHits: limit + 1, timeToExpire: seconds(c.ends - now), isBlocked: true, timeToBlockExpire: seconds(c.blockedUntil - now) };

    c.mine++;
    const total = c.mine + c.others, over = total > limit;
    if (over) c.blockedUntil = now + (blockDuration > 0 ? blockDuration : Math.max(c.ends - now, 1000));
    if (over || (c.mine >= limit * ALONE && c.mine - c.told >= limit * STEP)) this.compare(name, c);
    return { totalHits: total, timeToExpire: seconds(c.ends - now), isBlocked: over, timeToBlockExpire: over ? seconds(c.blockedUntil - now) : 0 };
  }

  private compare(name: string, c: Count) {
    if (c.comparing || !this.redis.there) return; // what Redis hasn't been told it hears when it is back
    const key = this.redis.key(`nimbus:rl:${this.redis.blind(name)}:${c.ends}`), add = c.mine - c.told;
    c.comparing = true;
    // told, even if the answer gets lost: better a few too little than somebody blocked too early
    c.told = c.mine;
    void this.redis
      .attempt((r) => r.pipeline().incrby(key, add).pexpireat(key, c.ends + 5_000).exec<[number, number]>(), 2)
      .then((a) => {
        if (a) c.others = Math.max(0, a.value[0] - c.told);
      })
      .finally(() => (c.comparing = false));
  }

  private forget(now = Date.now()) {
    for (const [name, c] of this.counts) if (c.ends <= now && c.blockedUntil <= now) this.counts.delete(name);
  }
}
