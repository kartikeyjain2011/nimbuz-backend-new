import { createHash, randomUUID } from 'node:crypto';
import { Global, Injectable, Logger, Module, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { KafkaLink } from '../kafka/kafka-link.service';
import { Lanes } from '../kafka/lanes';
import { MetricsService } from '../metrics/metrics.service';
import { attemptFrom, ClientAddresses, plainIp } from './client-addresses';
import { PrismaService } from '../prisma/prisma.service';
import { ms, type Tx } from '../prisma/sql';

export type ActivityType =
  | 'user.created'
  | 'auth.login'
  | 'queue.joined'
  | 'queue.ready'
  | 'queue.started'
  | 'queue.left'
  | 'queue.expired'
  | 'queue.refused'
  | 'session.created'
  | 'session.rig_ready'
  | 'session.rig_changed'
  | 'session.connected'
  | 'session.playing'
  | 'session.disconnected'
  | 'session.reconnected'
  | 'session.extended'
  | 'session.ended'
  | 'session.failed'
  | 'trial.bought'
  | 'trial.started'
  | 'trial.used'
  | 'trial.returned'
  | 'payment.failed'
  | 'subscription.charged'
  | 'subscription.renewed'
  | 'subscription.upgraded'
  | 'subscription.ended'
  | 'launch.opened'
  | 'launch.sign_in'
  | 'launch.running'
  | 'launch.closed'
  | 'launch.failed'
  | 'launch.blocked'
  | 'launch.reloaded'
  | 'seat.broken'
  | 'store.linked'
  | 'store.unlinked'
  | 'ownership.refused'
  | 'rig.not_clean'
  | 'rig.game'
  | 'rig.game_closed'
  | 'rig.changed'
  | 'rig.conflict'
  | 'rig.program_refused'
  | 'crash.api_restart'
  | 'crash.machine_restart'
  | 'crash.stream_restart'
  | 'crash.process_exit'
  | 'crash.pipeline'
  | 'tamper.bad_signature'
  | 'tamper.bad_stream_pass'
  | 'tamper.reused_stream_pass'
  | 'tamper.second_account'
  | 'tamper.machine_changed'
  | 'tamper.game_mismatch'
  | 'tamper.clock_jump'
  | 'tamper.metric_gap'
  | 'tamper.program_refused'
  | 'admin.viewed'
  | 'admin.acted';

export type NewActivity = {
  type: ActivityType;
  userId: string | null;
  regionId?: string | null;
  queueEntryId?: string | null;
  sessionId?: string | null;
  trialPassId?: string | null;
  rigName?: string | null;
  gameSlug?: string | null;
  /** Only the first event with this id is kept: for what may be reported twice (Clerk, Razorpay) or again and again. */
  sourceId?: string | null;
  reason?: string | null;
  data?: Record<string, string | number | boolean | null>;
};

/** An event as it travels: the same shape on the Kafka topic and for the handlers. */
export type ActivityMessage = Required<Omit<NewActivity, 'type' | 'sourceId'>> & { id: string; seq: number; type: ActivityType; at: string };

export type ActivityHandler = { name: string; types: readonly ActivityType[]; run: (e: ActivityMessage) => Promise<void> };

type Row = Omit<ActivityMessage, 'at' | 'seq'> & { seq: bigint; at: Date; publishedAt: Date | null; handledAt: Date | null };

/** Two jobs, each done by one process at a time: doing what follows from events, and handing them to Kafka. */
const HANDLE = 'activity', PUBLISH = 'activity:kafka';
/** If the process that does it dies, another one takes over after this long. */
const LEASE_MS = 20_000;
/** An event that hasn't come back from Kafka after this long is handled without it. Its own way takes about half a second. */
const DO_IT_OURSELVES_MS = 5_000;
/** One attempt at handling an event may take this long; then somebody else may try. */
const CLAIM_MS = 60_000;
const BATCH = 100;
/** Players whose events are handled side by side. */
const LANES = 5;

/**
 * The log of everything that happens in the queue and in sessions, and what follows from it.
 *
 *   add()     writes events in the caller's transaction: the change and its event exist together or not at all
 *   Kafka     one API process at a time hands them on in order to the topic KAFKA_PLAY_TOPIC (key = player, so one player's
 *             events stay in one partition, in order). Whichever process reads them there handles them
 *   ourselves straight from the table: everything while Kafka isn't set up, can't be reached or is slow, and what hasn't
 *             come back from it within seconds. Whoever is first does it; the other one finds it done
 *   handlers  playtime, monthly hours, trial status on the website. Safe to run twice for the same event (`once`)
 *
 * The queue and the sessions never wait for any of this. What Kafka missed while it was away is handed to it later.
 */
@Injectable()
export class ActivityLog implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(ActivityLog.name);
  private readonly me = randomUUID();
  private readonly handlers: ActivityHandler[] = [];
  private readonly lanes = new Lanes(LANES);
  private closing = false;
  private timer?: NodeJS.Timeout;
  private run?: Promise<void>;
  private again = false;
  private sending?: Promise<void>;
  private sendAgain = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly metrics: MetricsService,
    @Optional() private readonly link?: KafkaLink,
  ) {
    link?.read(this.topic, Number(config.get('KAFKA_ACTIVITY_PARTITIONS') ?? 6), (m) => this.arrived(m));
    link?.onOpen(() => this.kick());
  }

  /** Connected right now: events go out and come back. */
  get onTopic() {
    return !!this.link?.up;
  }

  get kafka() {
    return !!this.link?.enabled;
  }

  /** For the console: how the way through Kafka is doing. */
  get stream() {
    return this.link?.state;
  }
  private get topic() {
    return this.config.get<string>('KAFKA_PLAY_TOPIC') ?? this.config.get<string>('KAFKA_ACTIVITY_TOPIC') ?? 'nimbus.play';
  }

  on(handler: ActivityHandler) {
    this.handlers.push(handler);
  }

  /** Write events as part of the change they describe. Call it after the changed row is locked, so they are numbered in order. */
  async add(tx: Tx, events: NewActivity[]): Promise<number> {
    if (!events.length) return 0;
    return tx.$executeRaw`
      INSERT INTO "PlayEvent" ("type", "userId", "regionId", "queueEntryId", "sessionId", "trialPassId", "rigName", "gameSlug", "sourceId", "reason", "data", "at")
      SELECT e->>'type', e->>'userId', e->>'regionId', e->>'queueEntryId', e->>'sessionId', e->>'trialPassId', e->>'rigName',
        COALESCE(NULLIF(e->>'gameSlug', ''), e->'data'->>'game'), NULLIF(e->>'sourceId', ''), e->>'reason', COALESCE(e->'data', '{}'), clock_timestamp()
      FROM jsonb_array_elements(${JSON.stringify(events)}::jsonb) WITH ORDINALITY AS t(e, n) ORDER BY n
      ON CONFLICT ("sourceId") DO NOTHING`;
  }

  /** For what isn't part of another change. Returns how many were new. */
  record(events: NewActivity[]) {
    return this.add(this.prisma, events);
  }

  /** For what can go on for hours or be repeated by a stranger at will: written down at most once in `minutes`. */
  recordAtMost(minutes: number, event: NewActivity) {
    return this.record([{ ...event, sourceId: this.onceIn(minutes, event) }]);
  }

  private onceIn(minutes: number, event: NewActivity) {
    const about = [event.type, event.reason, event.sessionId, event.rigName].join('|');
    return `${event.type}:${createHash('sha256').update(about).digest('hex').slice(0, 16)}:${minutes}m${Math.floor(Date.now() / (minutes * 60_000))}`;
  }

  /**
   * A signature or stream pass that isn't genuine. Each one is counted (nimbus_tamper_attempts_total), one a minute of a
   * kind is written down. From which addresses it came is kept with it for the admins (ClientAddress), and nowhere else.
   */
  async suspicious(event: NewActivity, from: string | undefined) {
    this.metrics.tamper.inc({ type: event.type, reason: event.reason ?? '' });
    const sourceId = this.onceIn(1, event);
    const ip = plainIp(from);
    try {
      if (await this.record([{ ...event, sourceId }])) this.log.warn(`${event.type}: ${event.reason}`);
      if (ip) await attemptFrom(this.prisma, sourceId, ip);
    } catch (e) {
      this.log.error(`${event.type}: ${(e as Error).message}`);
    }
  }

  /** Something was just written: hand it on now instead of at the next tick. */
  kick() {
    if (this.closing) return;
    if (this.run) this.again = true;
    else this.run = this.drain().finally(() => (this.run = undefined));
    // on its own: a Kafka that lets us wait must not hold up what follows from the events
    if (!this.link?.open(this.topic)) return;
    if (this.sending) this.sendAgain = true;
    else this.sending = this.handOver().finally(() => (this.sending = undefined));
  }

  onApplicationBootstrap() {
    this.timer = setInterval(() => this.kick(), Number(this.config.get('ACTIVITY_INTERVAL_MS') ?? 2_000));
    if (!this.kafka) this.log.log('Kafka is off (KAFKA_BROKERS is not set): events are handled straight from the database');
  }

  async onModuleDestroy() {
    this.closing = true;
    clearInterval(this.timer);
    await Promise.all([this.run?.catch(() => {}), this.sending?.catch(() => {}), this.lanes.idle()]);
    await this.prisma.workerLease.deleteMany({ where: { name: { in: [HANDLE, PUBLISH] }, holder: this.me } }).catch(() => {});
  }

  /* ---------- handing events on ---------- */

  private async drain() {
    do {
      this.again = false;
      try {
        // the lease is renewed for every batch, so a long backlog can't outlive it
        while ((await this.waiting(Prisma.sql`"handledAt" IS NULL`)) && (await this.lead(HANDLE)) && (await this.handleDue()) === BATCH && !this.closing);
      } catch (e) {
        this.log.error(`activity: ${(e as Error).message}`);
      }
    } while (this.again && !this.closing);
  }

  private async handOver() {
    do {
      this.sendAgain = false;
      try {
        while (this.link!.open(this.topic) && (await this.waiting(Prisma.sql`"publishedAt" IS NULL`)) && (await this.lead(PUBLISH)) && (await this.publish()) === BATCH && !this.closing);
      } catch (e) {
        this.log.error(`activity, to Kafka: ${(e as Error).message}`);
      }
    } while (this.sendAgain && !this.closing);
  }

  private async waiting(what: Prisma.Sql) {
    return (await this.prisma.$queryRaw<unknown[]>`SELECT 1 FROM "PlayEvent" WHERE ${what} LIMIT 1`).length > 0;
  }

  /** Only one process at a time does a job, or one player's events could overtake each other. Runs out by itself if we die. */
  private async lead(job: string) {
    return (
      (await this.prisma.$executeRaw`
        INSERT INTO "WorkerLease" ("name", "holder", "until") VALUES (${job}, ${this.me}, clock_timestamp() + ${ms(LEASE_MS)})
        ON CONFLICT ("name") DO UPDATE SET "holder" = EXCLUDED."holder", "until" = EXCLUDED."until"
        WHERE "WorkerLease"."holder" = EXCLUDED."holder" OR "WorkerLease"."until" < clock_timestamp()`) === 1
    );
  }

  /** To Kafka, in the order things happened. Nothing is skipped: if a batch fails, it goes first next time. */
  private async publish() {
    const rows = await this.prisma.$queryRaw<Row[]>`SELECT * FROM "PlayEvent" WHERE "publishedAt" IS NULL ORDER BY seq LIMIT ${BATCH}`;
    if (!rows.length) return 0;
    const seqs = rows.map((r) => r.seq);
    try {
      await this.link!.send(
        this.topic,
        rows.map((r) => {
          const wire = playKafkaMessage(r);
          return { key: wire.key, value: wire.value, headers: { id: r.id, type: r.type }, timestamp: String(r.at.getTime()) };
        }),
      );
    } catch (e) {
      // some may have arrived: they are sent again once Kafka answers, and whoever reads them skips what is done
      this.metrics.activity.inc({ result: 'publish_failed' }, rows.length);
      this.log.warn(`Kafka did not take ${rows.length} event(s), they stay here until it does: ${(e as Error).message}`);
      return 0;
    }
    await this.prisma.$executeRaw`UPDATE "PlayEvent" SET "publishedAt" = clock_timestamp() WHERE seq = ANY(${seqs}::bigint[])`;
    this.metrics.activity.inc({ result: 'published' }, rows.length);
    return rows.length;
  }

  /**
   * Without Kafka, or while it can't be reached or is slow: everything. Otherwise only what hasn't come back from it in time.
   * A player's events wait behind an earlier one that has to be tried again; other players' go ahead.
   */
  private async handleDue() {
    const late = this.link?.quick ? Prisma.sql`AND e."at" < clock_timestamp() - ${ms(DO_IT_OURSELVES_MS)}` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT e.* FROM "PlayEvent" e
      WHERE e."handledAt" IS NULL AND e."nextAttemptAt" <= clock_timestamp() ${late}
        AND NOT EXISTS (SELECT 1 FROM "PlayEvent" b WHERE b."handledAt" IS NULL AND b."userId" = e."userId" AND b.seq < e.seq AND b."nextAttemptAt" > clock_timestamp())
      ORDER BY e.seq LIMIT ${BATCH}`;
    const players = new Map<string, Row[]>();
    for (const r of rows) players.set(r.userId ?? r.id, [...(players.get(r.userId ?? r.id) ?? []), r]);
    // players side by side, each one's events in order; a failure holds back only that player
    const lines = [...players.values()];
    let handled = 0;
    const next = async () => {
      for (let line = lines.shift(); line; line = lines.shift()) {
        for (const r of line) {
          if (!(await this.handle(message(r)))) break;
          handled++;
        }
      }
    };
    await Promise.all(Array.from({ length: LANES }, next));
    return handled;
  }

  /** A message from the topic. One player's stay in order; a slow one holds up nobody else. */
  private async arrived(m: { key?: string; value: string }) {
    const notice = this.closing ? null : parse(m.value);
    if (notice) await this.lanes.add(m.key ?? notice.id, () => this.deliver(notice.id, notice.type).catch((e: Error) => this.log.error(`${notice.type}: ${e.message}`)));
  }

  /**
   * A message from Confluent: the id and type of a row that is already in Postgres.
   * Marks that row published. A second delivery finds the same row and does not insert another.
   * A deferred row stays in the outbox for the fallback worker even after Kafka commits its offset.
   */
  async deliver(id: string, type: string) {
    const [row] = await this.prisma.$queryRaw<Row[]>`SELECT * FROM "PlayEvent" WHERE "id" = ${id}`;
    if (!row || row.type !== type) return false;
    await this.prisma.$executeRaw`UPDATE "PlayEvent" SET "publishedAt" = COALESCE("publishedAt", clock_timestamp()) WHERE "id" = ${id}`;
    if (row.handledAt) return true;
    return this.handle(message(row));
  }

  /** Kafka and fallback compete for the same expiring claim. Don't hold a database transaction across network I/O. */
  private async handle(e: ActivityMessage): Promise<boolean> {
    // Do not overtake a committed, unhandled event for this player, even after a partition change or retry.
    // Fence completion by the claim timestamp. Effects that can't be repeated still use once() below.
    const [claim] = await this.prisma.$queryRaw<{ until: Date }[]>`
      UPDATE "PlayEvent" e SET "nextAttemptAt" = clock_timestamp() + ${ms(CLAIM_MS)}
      WHERE e."id" = ${e.id} AND e."handledAt" IS NULL AND e."nextAttemptAt" <= clock_timestamp()::timestamptz(3)
        AND NOT EXISTS (SELECT 1 FROM "PlayEvent" b WHERE b."userId" = e."userId" AND b.seq < e.seq AND b."handledAt" IS NULL)
      RETURNING e."nextAttemptAt" AS until`;
    if (!claim) return false;
    try {
      for (const h of this.handlers) if (h.types.includes(e.type)) await h.run(e);
    } catch (err) {
      const [row] = await this.prisma.$queryRaw<{ attempts: number }[]>`
        UPDATE "PlayEvent" SET "attempts" = "attempts" + 1, "lastError" = ${(err as Error).message.slice(0, 500)},
          "nextAttemptAt" = clock_timestamp() + (ARRAY[1, 5, 30, 120, 600, 1800])[LEAST("attempts" + 1, 6)] * interval '1 second'
        WHERE "id" = ${e.id} AND "handledAt" IS NULL AND "nextAttemptAt" = ${claim.until} RETURNING "attempts"`;
      this.metrics.activity.inc({ result: 'handler_failed' });
      this.log[(row?.attempts ?? 0) > 3 ? 'error' : 'warn'](`${e.type} #${e.seq}: attempt ${row?.attempts ?? '?'} failed: ${(err as Error).message}`);
      return false;
    }
    // without Kafka there is nothing left to do for it
    const finished = await this.prisma.$executeRaw`
      UPDATE "PlayEvent" SET "handledAt" = clock_timestamp(), "lastError" = NULL, "publishedAt" = COALESCE("publishedAt", CASE WHEN ${!this.kafka}::boolean THEN clock_timestamp() END)
      WHERE "id" = ${e.id} AND "handledAt" IS NULL AND "nextAttemptAt" = ${claim.until}`;
    if (!finished) return false;
    this.metrics.activity.inc({ result: 'handled' });
    this.metrics.events.inc({ type: e.type });
    return true;
  }

  /**
   * Apply an event's effect exactly once: the note that it was done is written in the same transaction as the effect.
   * A second delivery finds the note and does nothing; a crash in between leaves neither.
   */
  once(handler: string, eventId: string, work: (tx: Tx) => Promise<void>) {
    return this.prisma.$transaction(async (tx) => {
      const first = await tx.$executeRaw`INSERT INTO "HandledEvent" ("handler", "eventId") VALUES (${handler}, ${eventId}) ON CONFLICT DO NOTHING`;
      if (first) await work(tx);
      return first === 1;
    });
  }

  /** Now and then: drop notes about events Kafka deleted long ago (they can't come back) and measure the backlog. */
  async tidy() {
    // Kafka was switched off: nobody is going to publish these any more
    if (!this.kafka) await this.prisma.$executeRaw`UPDATE "PlayEvent" SET "publishedAt" = clock_timestamp() WHERE "publishedAt" IS NULL AND "handledAt" IS NOT NULL`;
    await this.prisma.$executeRaw`DELETE FROM "HandledEvent" WHERE "at" < now() - interval '45 days'`;
    const [p] = await this.prisma.$queryRaw<{ waiting: number; oldest: number; unpublished: number }[]>`
      SELECT count(*) FILTER (WHERE "handledAt" IS NULL)::int AS waiting, COALESCE(extract(epoch FROM now() - min("at") FILTER (WHERE "handledAt" IS NULL)), 0)::float8 AS oldest,
        count(*) FILTER (WHERE "publishedAt" IS NULL)::int AS unpublished FROM "PlayEvent" WHERE "publishedAt" IS NULL OR "handledAt" IS NULL`;
    this.metrics.activityWaiting.set(p.waiting);
    this.metrics.activityOldest.set(p.oldest);
    this.metrics.activityUnpublished.set(p.unpublished);
  }
}

const message = (r: Row): ActivityMessage => ({
  id: r.id,
  seq: Number(r.seq),
  type: r.type,
  at: r.at.toISOString(),
  userId: r.userId,
  gameSlug: r.gameSlug ?? null,
  regionId: r.regionId,
  queueEntryId: r.queueEntryId,
  sessionId: r.sessionId,
  trialPassId: r.trialPassId,
  rigName: r.rigName,
  reason: r.reason,
  data: r.data,
});

/** What goes on the topic. The key is the player, so one player's events stay in order. The value is only the row's id and type. */
export function playKafkaMessage(row: { id: string; type: string; userId: string | null }) {
  return { key: row.userId ? row.userId : 'nimbus', value: JSON.stringify({ id: row.id, type: row.type }) };
}

function parse(value: string | undefined): { id: string; type: ActivityType } | null {
  try {
    const e = JSON.parse(value ?? '') as { id?: string; type?: ActivityType };
    return e.id && e.type ? { id: e.id, type: e.type } : null;
  } catch {
    return null; // not one of ours
  }
}

@Global()
@Module({ providers: [ActivityLog, ClientAddresses], exports: [ActivityLog, ClientAddresses] })
export class ActivityModule {}
