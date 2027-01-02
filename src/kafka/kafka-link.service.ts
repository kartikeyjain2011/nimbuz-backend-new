import { randomUUID } from 'node:crypto';
import type { KafkaJS } from '@confluentinc/kafka-javascript';
import { Global, Injectable, Logger, Module, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MetricsService } from '../metrics/metrics.service';
import { reason, within } from '../outside/within';
import { ensureTopics, kafkaClient, kafkaEnabled } from './kafka.client';

export type Outgoing = { key: string; value: string; headers?: Record<string, string>; timestamp?: string };
/** Gets every message of a topic. It looks after its own failures: what it throws is only logged. */
export type Reader = (m: { key?: string; value: string }) => Promise<void>;

/** A small message of our own now and then: so we know the way there is open, also when nobody plays … */
const BEAT_MS = 60_000;
/** … and when it isn't, this soon after it is again. */
const KNOCK_MS = 10_000;
/** A send that hangs is given up after this. Shorter than the lease of whoever sends (activity log: 20 s). */
const SEND_MS = 10_000;
const TICK_MS = 2_000;
const STATS_MS = 10_000;
/** The library comes back by itself after an outage. If it hasn't for this long, we start over with new connections. */
const START_OVER_MS = 3 * 60_000;
/** Slower than this, and it is quicker to do what follows from an event ourselves. From Mumbai to Ohio it takes half a second. */
const QUICK_MS = 1_500;
/** What isn't used is closed. Longer than a beat, so the ones we need stay: three or four of eight or nine. */
const IDLE_MS = 90_000;
/** Something of the library is worth a line in the log at most this often: cut off, it would write ten a second. */
const SPEAK_MS = 60_000;

type Stats = {
  brokers?: Record<string, { state: string; source?: string }>;
  cgrp?: { state: string; join_state: string; assignment_size: number };
  topics?: Record<string, { partitions: Record<string, { partition: number; consumer_lag: number }> }>;
};

/**
 * This process's one connection to Kafka: one producer and one consumer for everything, because Confluent counts
 * connections and each of them holds several.
 *
 * Nothing in the API needs it. What goes through here is written in Postgres before, and whoever sends looks at `open` and does
 * the work itself when the way is closed. So a Kafka that is slow, refuses us or is gone delays nobody, and when it is back,
 * everything goes on by itself. Messages carry ids and technical facts only: the cluster is in another country.
 */
@Injectable()
export class KafkaLink implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Kafka');
  private readonly me = randomUUID();
  private readonly topics = new Map<string, { numPartitions: number; read: Reader }>();
  private readonly opened: (() => void)[] = [];
  private producer?: KafkaJS.Producer;
  private consumer?: KafkaJS.Consumer;
  private timer?: NodeJS.Timeout;
  private turn?: Promise<void>;
  private closing = false;

  /** the last send worked */
  private sends = false;
  /** we are in the group that reads, and it is settled */
  private reads = false;
  private readonly rest = new Map<string, number>();
  private readonly connections = { producer: 0, consumer: 0 };
  private lag: Record<string, number> = {};
  private statsAt = 0;
  private beatAt = 0;
  private okAt: number | null = null;
  private downSince = Date.now();
  private ms: number | null = null;
  private tries = 0;
  private tryAt = 0;
  private problem: string | null = null;
  private was = false;
  private spoke = 0;
  private unsaid = 0;

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  get enabled() {
    return kafkaEnabled(this.config);
  }

  /** Messages can go out on this topic right now. */
  open(topic: string) {
    return this.sends && (this.rest.get(topic) ?? 0) < Date.now();
  }

  /** There and back: messages go out, and this process is one of those who read them. */
  get up() {
    return this.sends && this.reads;
  }

  /** … and fast enough to wait for what comes back. */
  get quick() {
    return this.up && (this.ms ?? 0) < QUICK_MS;
  }

  /** For the console: since when, how fast, and what is wrong. */
  get state() {
    return { enabled: this.enabled, up: this.up, okAt: this.okAt, ms: this.ms, problem: this.up ? null : this.problem, lag: Object.values(this.lag).reduce((a, b) => a + b, 0) };
  }

  /** Read a topic. Only before the API has started. The first one also carries our own small messages. */
  read(topic: string, numPartitions: number, read: Reader) {
    this.topics.set(topic, { numPartitions, read });
  }

  /** Called every time the way is open again. */
  onOpen(run: () => void) {
    this.opened.push(run);
  }

  /** Throws at once when the way is closed, and after 10 s when it turns out to be. */
  async send(topic: string, messages: Outgoing[]) {
    if (!this.producer || !this.open(topic)) throw new Error(this.problem ?? 'Kafka is not connected');
    try {
      await this.out(topic, messages);
    } catch (e) {
      // is it this topic or the whole way? Our own message finds out
      this.rest.set(topic, Date.now() + KNOCK_MS);
      this.beatAt = 0;
      throw e;
    }
  }

  onApplicationBootstrap() {
    if (!this.enabled || !this.topics.size) return;
    this.tell();
    this.again(0);
  }

  async onModuleDestroy() {
    this.closing = true;
    clearTimeout(this.timer);
    await within(5_000, this.turn ?? Promise.resolve(), 'still busy').catch(() => {});
    await this.leave(5_000);
  }

  private again(wait: number) {
    if (this.closing) return;
    this.timer = setTimeout(() => {
      this.turn = this.look()
        .catch((e) => this.log.error(reason(e)))
        .finally(() => this.again(TICK_MS));
    }, wait);
    this.timer.unref();
  }

  /** Every two seconds: get in, send our own message when it is time, notice what changed. */
  private async look() {
    const now = Date.now();
    if (!this.producer) {
      if (now >= this.tryAt) await this.join();
    } else if (now - this.beatAt >= (this.sends ? BEAT_MS : KNOCK_MS)) await this.beat();
    // no word from the consumer about itself is no good sign either
    if (this.reads && Date.now() - this.statsAt > 4 * STATS_MS) this.reads = false;
    this.tell();
    if (this.producer && !this.up && Date.now() - this.downSince > START_OVER_MS) {
      this.log.warn(`not back by itself for ${START_OVER_MS / 60_000} minutes: starting over`);
      await this.leave(10_000);
      this.downSince = Date.now();
    }
  }

  private async join() {
    const kafka = kafkaClient(this.config, this.ear()), common = { 'statistics.interval.ms': STATS_MS, 'connections.max.idle.ms': IDLE_MS };
    const producer = kafka.producer({
      // kept by all copies or not at all, and nothing twice or out of order because of a repetition
      kafkaJS: { idempotent: true, acks: -1, allowAutoTopicCreation: false },
      retries: 2_147_483_647,
      'message.timeout.ms': SEND_MS,
      stats_cb: (s: unknown) => this.hear('producer', s),
      ...common,
    } as KafkaJS.ProducerConstructorConfig);
    const consumer = kafka.consumer({
      kafkaJS: { groupId: this.config.get<string>('KAFKA_ACTIVITY_GROUP_ID') ?? 'nimbus-play', fromBeginning: true, allowAutoTopicCreation: false, sessionTimeout: 30_000, heartbeatInterval: 5_000, maxWaitTimeInMs: 5_000 },
      'partition.assignment.strategy': 'roundrobin', // two processes, two topics: each gets one
      stats_cb: (s: unknown) => this.hear('consumer', s),
      ...common,
    } as KafkaJS.ConsumerConstructorConfig);
    this.problem = null;
    try {
      if (this.config.get<string>('KAFKA_CREATE_TOPICS') !== 'false') for (const t of await ensureTopics(kafka, [...this.topics].map(([topic, { numPartitions }]) => ({ topic, numPartitions })))) this.log.log(`created topic ${t}`);
      await producer.connect();
      await consumer.connect();
      await consumer.subscribe({ topics: [...this.topics.keys()] });
      await consumer.run({ partitionsConsumedConcurrently: this.topics.size, eachMessage: ({ topic, message }) => this.arrived(topic, message) });
      if (this.closing) throw new Error('the API is stopping');
      this.producer = producer;
      this.consumer = consumer;
      this.tries = 0;
      await this.beat();
    } catch (e) {
      // what the library heard from the other side says more than its own "transport failure"
      const refused = /authenticat|authoriz/i.test(this.problem ?? '') ? this.problem : null;
      this.problem = refused ?? reason(e);
      const wait = Math.min(refused ? 300_000 : 60_000, (refused ? 30_000 : 5_000) * 2 ** this.tries++);
      this.tryAt = Date.now() + wait;
      if (!this.closing) this.log.error(`can't get in, next try in ${wait / 1000} s (until then we do its work ourselves): ${this.problem}`);
      await Promise.allSettled([consumer.disconnect(), producer.disconnect()]);
    }
  }

  private async leave(ms: number) {
    const { producer, consumer } = this;
    this.producer = this.consumer = undefined;
    this.sends = this.reads = false;
    this.connections.producer = this.connections.consumer = 0;
    await within(ms, Promise.allSettled([consumer?.disconnect(), producer?.disconnect()]), 'the connection did not close').catch((e) => this.log.warn(reason(e)));
  }

  private async beat() {
    this.beatAt = Date.now();
    const [topic] = this.topics.keys();
    await this.out(topic, [{ key: 'nimbus', value: JSON.stringify({ type: 'beat', from: this.me, at: new Date().toISOString() }), headers: { type: 'beat' } }]).then(
      () => this.worked(),
      (e) => {
        this.sends = false;
        this.problem ??= reason(e);
      },
    );
  }

  private async out(topic: string, messages: Outgoing[]) {
    const began = performance.now();
    try {
      await this.producer!.send({ topic, messages });
    } catch (e) {
      this.metrics?.kafkaMessages.inc({ topic, result: 'not_sent' }, messages.length);
      throw e;
    }
    this.ms = Math.round(performance.now() - began);
    this.okAt = Date.now();
    this.metrics?.kafkaMessages.inc({ topic, result: 'sent' }, messages.length);
  }

  private worked() {
    const closed = !this.sends || this.rest.size > 0;
    this.sends = true;
    this.problem = null;
    this.rest.clear();
    if (closed) for (const run of this.opened) run();
  }

  private async arrived(topic: string, m: { key?: Buffer | string | null; value: Buffer | null; headers?: unknown }) {
    const value = m.value?.toString();
    this.metrics?.kafkaMessages.inc({ topic, result: 'received' });
    if (!value || value.startsWith('{"type":"beat"')) return;
    try {
      await this.topics.get(topic)?.read({ key: m.key?.toString(), value });
    } catch (e) {
      this.log.error(`${topic}: ${reason(e)}`);
    }
  }

  /** What the two clients say about themselves every ten seconds. */
  private hear(who: 'producer' | 'consumer', event: unknown) {
    const text = typeof event === 'string' ? event : (event as { message?: string })?.message;
    if (!text || (who === 'consumer' ? !this.consumer : !this.producer)) return;
    try {
      const s = JSON.parse(text) as Stats;
      this.connections[who] = Object.values(s.brokers ?? {}).filter((b) => b.state === 'UP').length;
      if (who === 'producer') return;
      this.statsAt = Date.now();
      this.reads = s.cgrp?.state === 'up' && s.cgrp.join_state === 'steady' && this.connections.consumer > 0;
      this.lag = Object.fromEntries(Object.entries(s.topics ?? {}).map(([topic, t]) => [topic, Object.values(t.partitions).reduce((n, p) => n + (p.partition >= 0 && p.consumer_lag > 0 ? p.consumer_lag : 0), 0)]));
    } catch {
      // not for us
    }
  }

  /** Say what changed, once. */
  private tell() {
    const now = Date.now(), up = this.up;
    if (up) this.downSince = now;
    if (up !== this.was) {
      if (up) this.log.log(`connected: ${[...this.topics.keys()].join(', ')}, there and acknowledged in ${this.ms} ms`);
      else this.log.warn(`not connected any more, we do its work ourselves until it is back: ${this.problem ?? 'the group that reads is being sorted out'}`);
      this.was = up;
    }
    const m = this.metrics, service = 'confluent';
    m?.linkUp.set({ service }, up ? 1 : 0);
    if (this.okAt) m?.linkOkAt.set({ service }, this.okAt / 1000);
    if (this.ms !== null) m?.linkSeconds.set({ service }, this.ms / 1000);
    m?.kafkaConnections.set(this.connections.producer + this.connections.consumer);
    for (const [topic, n] of Object.entries(this.lag)) m?.kafkaLag.set({ topic }, n);
  }

  /** The library's own words: kept as the reason, and written down at most once a minute. */
  private ear(): KafkaJS.Logger {
    const say = (text: unknown) => {
      const words = String(text);
      if (/authenticat|authoriz/i.test(words) || !this.problem) this.problem = words.replace(/^.*?(SASL authentication error|Error): /, '$1: ').slice(0, 200);
      if (Date.now() - this.spoke < SPEAK_MS) return void this.unsaid++;
      this.log.warn(`${words.slice(0, 300)}${this.unsaid ? ` (and ${this.unsaid} more like it in between)` : ''}`);
      this.spoke = Date.now();
      this.unsaid = 0;
    };
    const ear: KafkaJS.Logger = { info() {}, debug() {}, warn() {}, error: say, setLogLevel() {}, namespace: () => ear };
    return ear;
  }
}

@Global()
@Module({ providers: [KafkaLink], exports: [KafkaLink] })
export class KafkaModule {}
