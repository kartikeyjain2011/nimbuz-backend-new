import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ThrottlerStorageService, type ThrottlerStorage } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import { Redis } from '@upstash/redis';

/** Upstash Redis over HTTPS (works from anywhere, no connection pool). Off when UPSTASH_REDIS_REST_URL is unset. */
@Injectable()
export class RedisService {
  readonly client: Redis | null;
  constructor(config: ConfigService) {
    const url = config.get<string>('UPSTASH_REDIS_REST_URL');
    const token = config.get<string>('UPSTASH_REDIS_REST_TOKEN');
    this.client = url && token ? new Redis({ url, token, retry: { retries: 2 } }) : null;
  }

  get enabled() {
    return this.client !== null;
  }

  /** Cache-aside: return the cached JSON value, or compute it and cache it for `ttlSeconds`. Falls through on errors. */
  async cached<T>(key: string, ttlSeconds: number, compute: () => Promise<T>): Promise<T> {
    if (!this.client) return compute();
    const hit = await this.client.get<T>(key).catch(() => null);
    if (hit !== null && hit !== undefined) return hit;
    const value = await compute();
    await this.client.set(key, value, { ex: ttlSeconds }).catch(() => {});
    return value;
  }

  async del(key: string) {
    await this.client?.del(key).catch(() => {});
  }
}

/**
 * @nestjs/throttler storage in Upstash Redis, so rate limits are shared by every API instance and survive restarts.
 * Fixed window per key + optional block. If Redis is unreachable it falls back to per-instance memory (fail open
 * rather than blocking real customers).
 */
export class UpstashThrottlerStorage implements ThrottlerStorage {
  private readonly log = new Logger('RateLimit');
  private readonly memory = new ThrottlerStorageService();
  private warned = false;

  constructor(private readonly redis: Redis) {}

  async increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string): Promise<ThrottlerStorageRecord> {
    const hitsKey = `nimbus:rl:${throttlerName}:${key}`;
    const blockKey = `nimbus:rl:block:${throttlerName}:${key}`;
    try {
      const blockedFor = await this.redis.pttl(blockKey);
      if (blockedFor > 0) {
        return { totalHits: limit + 1, timeToExpire: Math.ceil(blockedFor / 1000), isBlocked: true, timeToBlockExpire: Math.ceil(blockedFor / 1000) };
      }
      const p = this.redis.pipeline();
      p.incr(hitsKey);
      p.pexpire(hitsKey, ttl, 'NX');
      p.pttl(hitsKey);
      const [hits, , pttl] = (await p.exec()) as [number, number, number];
      const timeToExpire = Math.ceil(Math.max(pttl, 0) / 1000);
      if (hits > limit) {
        const block = blockDuration > 0 ? blockDuration : Math.max(pttl, 1000);
        await this.redis.set(blockKey, 1, { px: block });
        return { totalHits: hits, timeToExpire, isBlocked: true, timeToBlockExpire: Math.ceil(block / 1000) };
      }
      return { totalHits: hits, timeToExpire, isBlocked: false, timeToBlockExpire: 0 };
    } catch (e) {
      if (!this.warned) this.log.warn(`Upstash unavailable, rate limiting per instance for now: ${(e as Error).message}`);
      this.warned = true;
      return this.memory.increment(key, ttl, limit, blockDuration, throttlerName);
    }
  }
}

@Global()
@Module({ providers: [RedisService], exports: [RedisService] })
export class RedisModule {}
