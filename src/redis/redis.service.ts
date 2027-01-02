import { createHmac } from 'node:crypto';
import { Global, Injectable, Logger, Module, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from '@upstash/redis';
import { MetricsService } from '../metrics/metrics.service';
import { reason } from '../outside/within';

/** An answer that takes longer counts as none: everything in here can be done without. */
const TIMEOUT_MS = 500;
/** This long a request waits for a cached answer, then it asks the database itself. From our cluster Redis answers in 2 ms. */
const PATIENCE_MS = 50;
/** We ask whether Redis is there, not a player's request. Upstash doesn't charge for it. After a failure: 1, 2, 4, 8, 15 s. */
const LOOK_MS = 15_000;
/** An answer that is this slow is of no use to anybody: as good as away. */
const SLOW_MS = 250;
/** When many ask for the same at once, neither Redis nor the database notices: it is kept here for a moment too. */
const HERE_MS = 3_000;

const pause = (ms: number) => new Promise<null>((r) => setTimeout(() => r(null), ms).unref());

/**
 * Upstash Redis over HTTPS (works from anywhere, no connection pool). Off when UPSTASH_REDIS_REST_URL is unset.
 * Holds only what may be lost at any moment: rate limits and answers cached for seconds. Places in line, sessions, hours and
 * prices that are charged live in Postgres and never here.
 *
 * Nobody waits for it: as soon as it is slow, refuses us or is gone, it is left out, and only our own question every few
 * seconds finds out when it is back.
 */
@Injectable()
export class RedisService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Redis');
  private readonly client: Redis | null;
  private readonly prefix: string;
  private readonly secret: string;
  private readonly here = new Map<string, { until: number; value: unknown }>();
  private readonly asked = new Map<string, Promise<unknown>>();
  private up = false;
  private okAt: number | null = null;
  private ms: number | null = null;
  private problem: string | null = null;
  private failures = 0;
  /** It answers, but refused a command (spending limit reached, a right taken away): then only a command tells when that is over. */
  private refused = false;
  private timer?: NodeJS.Timeout;
  private closing = false;

  constructor(
    config: ConfigService,
    @Optional() private readonly metrics?: MetricsService,
  ) {
    const url = config.get<string>('UPSTASH_REDIS_REST_URL')?.trim();
    const token = config.get<string>('UPSTASH_REDIS_REST_TOKEN')?.trim();
    this.prefix = config.get<string>('REDIS_KEY_PREFIX') ?? '';
    this.secret = token ?? '';
    this.client = url && token ? new Redis({ url, token, retry: false, signal: () => AbortSignal.timeout(TIMEOUT_MS), enableTelemetry: false }) : null;
    this.log.log(this.client ? `on: ${new URL(url!).host}` : 'off (UPSTASH_REDIS_REST_URL is not set): each API process counts rate limits for itself and nothing is cached');
  }

  get enabled() {
    return this.client !== null;
  }

  /** It answers, and fast enough to be of use. */
  get there() {
    return this.up;
  }

  /** For the console: is it there, since when, how fast, and what is wrong. */
  get state() {
    return { enabled: this.enabled, up: this.up, okAt: this.okAt, ms: this.ms, problem: this.up ? null : this.problem };
  }

  async onApplicationBootstrap() {
    if (this.client) await this.look(); // a wrong key shows in the first lines of the log
  }

  onModuleDestroy() {
    this.closing = true;
    clearTimeout(this.timer);
  }

  /** The name a key has in Redis. Installations that share a database must not read each other's answers. */
  key(name: string) {
    return this.prefix + name;
  }

  /** For names that say something about a person, like an internet address: Redis only gets to see what this makes of them. */
  blind(name: string) {
    return createHmac('sha256', this.secret).update(name).digest('base64url').slice(0, 22);
  }

  /** Do something in Redis. Null = it's off, too slow or broken: carry on without. `commands` is what Upstash will charge for. */
  async attempt<T>(work: (redis: Redis) => Promise<T>, commands = 1): Promise<{ value: T } | null> {
    if (!this.client || !this.up) return null;
    try {
      this.metrics?.redisCommands.inc(commands);
      return { value: await work(this.client) };
    } catch (e) {
      this.lost(e);
      return null;
    }
  }

  /**
   * Cache-aside: return the cached JSON value, or compute it and cache it for `ttlSeconds`. However many ask at the same
   * moment, it is fetched once. Only for what may be some seconds old: what somebody pays is never read from here.
   */
  async cached<T>(key: string, ttlSeconds: number, compute: () => Promise<T>): Promise<T> {
    if (!this.client) return compute();
    const here = this.here.get(key);
    if (here && here.until > Date.now()) return here.value as T;
    let asked = this.asked.get(key) as Promise<T> | undefined;
    if (!asked) {
      asked = this.fetch(key, ttlSeconds, compute).finally(() => this.asked.delete(key));
      this.asked.set(key, asked);
    }
    return asked;
  }

  private async fetch<T>(key: string, ttlSeconds: number, compute: () => Promise<T>): Promise<T> {
    const name = this.key(key);
    const hit = this.up ? await Promise.race([this.attempt((r) => r.get<T>(name)), pause(PATIENCE_MS)]) : null;
    let value = hit?.value;
    if (value === null || value === undefined) {
      value = await compute();
      void this.attempt((r) => r.set(name, value, { ex: ttlSeconds })); // nobody waits for that
    }
    this.here.set(key, { until: Date.now() + Math.min(HERE_MS, (ttlSeconds * 1000) / 3), value });
    return value;
  }

  /** Not valid any more. Should Redis not hear of it, the old answer is gone within seconds all the same. */
  del(key: string) {
    this.here.delete(key);
    void this.attempt((r) => r.del(this.key(key)));
  }

  /** Is it there, and fast enough to be of use? */
  private async look() {
    const ask = async () => {
      const began = performance.now();
      if (this.refused) {
        this.metrics?.redisCommands.inc();
        await this.client!.get(this.key('nimbus:there'));
      } else await this.client!.ping();
      return Math.round(performance.now() - began);
    };
    try {
      let ms = await ask();
      // the first question on a new line also pays for opening it: the second one says how fast Redis is
      if (ms > SLOW_MS) ms = await ask();
      this.ms = ms;
      if (ms > SLOW_MS) throw new Error(`it took ${ms} ms to answer`);
      if (!this.up) this.log.log(`connected, answers in ${ms} ms${this.failures ? ` (was away for ${this.failures} of our questions)` : ''}`);
      this.up = true;
      this.okAt = Date.now();
      this.failures = 0;
      this.refused = false;
      this.problem = null;
      this.tell(LOOK_MS);
    } catch (e) {
      this.lost(e);
    }
  }

  private lost(e: unknown) {
    const why = reason(e);
    if (this.up || !this.failures || why !== this.problem) this.log.warn(`not there, going on without it: ${why}`);
    this.up = false;
    this.problem = why;
    this.failures++;
    this.refused = (e as Error).name === 'UpstashError' && !/auth|token|password/i.test(why);
    this.tell(Math.min(this.refused ? 5 * 60_000 : LOOK_MS, 1_000 * 2 ** Math.min(this.failures - 1, 9)));
  }

  private tell(next: number) {
    const service = 'upstash';
    this.metrics?.linkUp.set({ service }, this.up ? 1 : 0);
    if (this.okAt) this.metrics?.linkOkAt.set({ service }, this.okAt / 1000);
    if (this.ms !== null) this.metrics?.linkSeconds.set({ service }, this.ms / 1000);
    clearTimeout(this.timer);
    if (this.closing) return;
    this.timer = setTimeout(() => void this.look(), next);
    this.timer.unref();
  }
}

@Global()
@Module({ providers: [RedisService], exports: [RedisService] })
export class RedisModule {}
