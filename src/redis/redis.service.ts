import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ThrottlerStorageService, type ThrottlerStorage } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import { Redis } from '@upstash/redis';

/** An answer that takes longer is not worth waiting for: everything in here can be done without. */
const TIMEOUT_MS = 800;
/** After a failure Redis is left alone for this long, so an outage costs one short wait and not one per request. */
const REST_MS = 15_000;

/**
 * Upstash Redis over HTTPS (works from anywhere, no connection pool). Off when UPSTASH_REDIS_REST_URL is unset.
 * Holds only what may be lost at any moment: rate limits and answers cached for seconds. Places in line, sessions and
 * hours live in Postgres and never here.
 */
@Injectable()
export class RedisService {
  private readonly log = new Logger('Redis');
  private readonly client: Redis | null;
  private readonly prefix: string;
  private restUntil = 0;

  constructor(config: ConfigService) {
    const url = config.get<string>('UPSTASH_REDIS_REST_URL');
    const token = config.get<string>('UPSTASH_REDIS_REST_TOKEN');
    this.prefix = config.get<string>('REDIS_KEY_PREFIX') ?? '';
    this.client = url && token ? new Redis({ url, token, retry: { retries: 1, backoff: () => 50 }, signal: () => AbortSignal.timeout(TIMEOUT_MS), enableTelemetry: false }) : null;
    this.log.log(this.client ? `on: ${new URL(url!).host}` : 'off (UPSTASH_REDIS_REST_URL is not set): each API process counts rate limits for itself and nothing is cached');
  }

  get enabled() {
    return this.client !== null;
  }

  /** The name a key has in Redis. Installations that share a database (local and live) must not read each other's answers. */
  key(name: string) {
    return this.prefix + name;
  }

  /** Do something in Redis. Null = it's off, too slow or broken: carry on without. */
  async attempt<T>(work: (redis: Redis) => Promise<T>): Promise<{ value: T } | null> {
    if (!this.client || Date.now() < this.restUntil) return null;
    try {
      return { value: await work(this.client) };
    } catch (e) {
      if (Date.now() >= this.restUntil) this.log.warn(`no answer from Redis, going on without it for ${REST_MS / 1000} s: ${(e as Error).message}`);
      this.restUntil = Date.now() + REST_MS;
      return null;
    }
  }

  /** Cache-aside: return the cached JSON value, or compute it and cache it for `ttlSeconds`. */
  async cached<T>(key: string, ttlSeconds: number, compute: () => Promise<T>): Promise<T> {
    const name = this.key(key);
    const hit = await this.attempt((r) => r.get<T>(name));
    if (hit && hit.value !== null && hit.value !== undefined) return hit.value;
    const value = await compute();
    await this.attempt((r) => r.set(name, value, { ex: ttlSeconds }));
    return value;
  }

  async del(key: string) {
    await this.attempt((r) => r.del(this.key(key)));
  }
}

/**
 * @nestjs/throttler storage in Upstash Redis, so rate limits are shared by every API instance and survive restarts.
 * Fixed window per key + optional block, in one round trip. Without Redis each instance counts for itself (fail open
 * rather than blocking real customers).
 */
export class UpstashThrottlerStorage implements ThrottlerStorage {
  private readonly memory = new ThrottlerStorageService();

  constructor(private readonly redis: RedisService) {}

  async increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string): Promise<ThrottlerStorageRecord> {
    const hitsKey = this.redis.key(`nimbus:rl:${throttlerName}:${key}`);
    const blockKey = this.redis.key(`nimbus:rl:block:${throttlerName}:${key}`);
    const answer = await this.redis.attempt((r) => r.pipeline().pttl(blockKey).incr(hitsKey).pexpire(hitsKey, ttl, 'NX').pttl(hitsKey).exec<[number, number, number, number]>());
    if (!answer) return this.memory.increment(key, ttl, limit, blockDuration, throttlerName);
    const [blockedFor, hits, , left] = answer.value;
    if (blockedFor > 0) return { totalHits: limit + 1, timeToExpire: Math.ceil(blockedFor / 1000), isBlocked: true, timeToBlockExpire: Math.ceil(blockedFor / 1000) };
    const timeToExpire = Math.ceil(Math.max(left, 0) / 1000);
    if (hits <= limit) return { totalHits: hits, timeToExpire, isBlocked: false, timeToBlockExpire: 0 };
    const block = blockDuration > 0 ? blockDuration : Math.max(left, 1000);
    await this.redis.attempt((r) => r.set(blockKey, 1, { px: block }));
    return { totalHits: hits, timeToExpire, isBlocked: true, timeToBlockExpire: Math.ceil(block / 1000) };
  }
}

@Global()
@Module({ providers: [RedisService], exports: [RedisService] })
export class RedisModule {}
