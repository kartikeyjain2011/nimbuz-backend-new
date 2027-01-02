import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { MetricsService } from '../metrics/metrics.service';
import { PrismaService } from '../prisma/prisma.service';
import { ms } from '../prisma/sql';
import { reason, within } from './within';

export type Sender = 'razorpay' | 'clerk';
export type Letter = { id: string; source: Sender; event: string; payload: unknown; attempts: number; receivedAt: Date };
/** Does what a message asks for. Safe to run again. Answers in a few words what came of it; throws to be called again later. */
export type LetterHandler = (letter: Letter) => Promise<string>;

/** After a failed attempt: 10 s, 1 min, 5 min, 30 min, 2 h, 6 h, 12 h. Then it is given up, and the numbers say so. */
const AGAIN_MS = [10_000, 60_000, 5 * 60_000, 30 * 60_000, 2 * 3600_000, 6 * 3600_000, 12 * 3600_000];
/** One attempt may take this long … */
const PATIENCE_MS = 60_000;
/** … and if the process dies meanwhile, another one starts over after this. */
const LEASE_MS = 120_000;
const TICK_MS = 10_000;
const KEEP_DAYS = 180;

/**
 * The letter box for other services. A message whose signature is genuine is written down and answered at once; the work
 * comes after that, here or in another API process, and again until it is done. So nothing is lost when a process dies in
 * between or the other side doesn't answer our questions, and a message that arrives twice finds itself already here.
 */
@Injectable()
export class Inbox implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(Inbox.name);
  private readonly handlers = new Map<Sender, LetterHandler>();
  private timer?: NodeJS.Timeout;
  private cleaning?: NodeJS.Timeout;
  private run?: Promise<void>;
  private again = false;
  private closing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
  ) {}

  on(source: Sender, handler: LetterHandler) {
    this.handlers.set(source, handler);
  }

  /** Call it only after the signature was checked. False = this message was here before. */
  async receive(source: Sender, id: string, event: string, payload: object): Promise<boolean> {
    const isNew = (await this.prisma.$executeRaw`
      INSERT INTO "WebhookEvent" ("id", "source", "event", "payload") VALUES (${id}, ${source}, ${event.slice(0, 100)}, ${JSON.stringify(payload)}::jsonb) ON CONFLICT ("id") DO NOTHING`) === 1;
    this.metrics.messages.inc({ service: source, event: event.slice(0, 100), result: isNew ? 'received' : 'again' });
    if (isNew) void this.drain(); // now instead of at the next tick
    return isNew;
  }

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.drain(), TICK_MS);
    this.cleaning = setInterval(() => void this.forgetOld().catch((e: Error) => this.log.warn(`old messages: ${e.message}`)), 3600_000);
  }

  async onModuleDestroy() {
    this.closing = true;
    clearInterval(this.timer);
    clearInterval(this.cleaning);
    await this.run?.catch(() => {});
  }

  /** Everything that is due. Any API process may do it: a message is taken by exactly one. */
  drain(): Promise<void> {
    if (this.run) this.again = true;
    else if (!this.closing) {
      this.run = this.work().finally(() => {
        this.run = undefined;
        if (this.again) return this.drain(); // asked for at the very last moment
      });
    }
    return this.run ?? Promise.resolve();
  }

  private async work() {
    do {
      this.again = false;
      try {
        for (let taken = await this.take(); taken.length; taken = this.closing ? [] : await this.take()) await Promise.all(taken.map((l) => this.handle(l)));
      } catch (e) {
        this.log.error(`messages from outside: ${(e as Error).message}`);
      }
    } while (this.again && !this.closing);
  }

  /** The times in the table are rounded to milliseconds, so "now" is too: otherwise what came this very moment isn't due yet. */
  private take() {
    return this.prisma.$queryRaw<Letter[]>`
      UPDATE "WebhookEvent" SET "attempts" = "attempts" + 1, "nextAttemptAt" = clock_timestamp() + ${ms(LEASE_MS)}
      WHERE "id" IN (SELECT "id" FROM "WebhookEvent" WHERE "handledAt" IS NULL AND "nextAttemptAt" <= clock_timestamp()::timestamptz(3) AND "source" IN (${Prisma.join([...this.handlers.keys(), ''])}) ORDER BY "receivedAt" LIMIT 5 FOR UPDATE SKIP LOCKED)
      RETURNING "id", "source", "event", "payload", "attempts", "receivedAt"`;
  }

  private async handle(l: Letter) {
    try {
      const result = await within(PATIENCE_MS, this.handlers.get(l.source)!(l), 'not done');
      await this.prisma.$executeRaw`UPDATE "WebhookEvent" SET "handledAt" = clock_timestamp(), "nextAttemptAt" = NULL, "lastError" = NULL, "result" = ${result.slice(0, 200)} WHERE "id" = ${l.id} AND "handledAt" IS NULL`;
      this.metrics.messages.inc({ service: l.source, event: l.event, result: 'handled' });
      this.log.log(`${l.source} ${l.event}: ${result}`);
    } catch (e) {
      const wait = AGAIN_MS[l.attempts - 1], why = reason(e);
      // only if it is still this attempt's turn
      await this.prisma.$executeRaw`
        UPDATE "WebhookEvent" SET "lastError" = ${why}, "nextAttemptAt" = ${wait === undefined ? Prisma.sql`NULL` : Prisma.sql`clock_timestamp() + ${ms(wait)}`}
        WHERE "id" = ${l.id} AND "handledAt" IS NULL AND "attempts" = ${l.attempts}`.catch(() => {});
      this.metrics.messages.inc({ service: l.source, event: l.event, result: wait === undefined ? 'given_up' : 'failed' });
      this.log[wait === undefined ? 'error' : 'warn'](`${l.source} ${l.event} (${l.id}): attempt ${l.attempts} failed${wait === undefined ? ', given up: a person has to look' : `, again in ${wait / 1000} s`}: ${why}`);
    }
  }

  /** Long after the last possible repetition (Razorpay and Clerk try for a day or a few). */
  private forgetOld() {
    return this.prisma.$executeRaw`DELETE FROM "WebhookEvent" WHERE "handledAt" < now() - ${KEEP_DAYS}::int * interval '1 day'`;
  }
}
