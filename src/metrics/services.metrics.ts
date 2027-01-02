import { Injectable, Logger } from '@nestjs/common';
import { Gauge, type Registry } from 'prom-client';
import { PrismaService } from '../prisma/prisma.service';

type Messages = { service: string; last: number | null; waiting: number; oldest: number; failed: number };
type Check = { service: string; okAt: number | null; ok: boolean; checked: number; repaired: number; open: number; detail: { open?: Record<string, number>; also?: Record<string, number> } };

/**
 * Is the traffic with other services (Razorpay, Clerk, the mail server) alive, and do our books and theirs agree? Read from
 * the database when /metrics is scraped, so every API process says the same: use max by (service), never sum.
 *
 * Worth an alert: a check that hasn't gone through for three of its turns, anything open, anything waiting long or given up.
 */
@Injectable()
export class ServicesMetrics {
  private readonly log = new Logger(ServicesMetrics.name);
  private readonly g: Record<'last' | 'waiting' | 'oldest' | 'failed' | 'okAt' | 'ok' | 'checked' | 'repaired' | 'open' | 'kinds' | 'counted', Gauge>;
  private pending: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    registry: Registry,
  ) {
    const gauge = (name: string, help: string, ...more: string[]) => new Gauge({ name: `nimbus_service_${name}`, help, labelNames: ['service', ...more], registers: [registry] });
    this.g = {
      last: gauge('message_last_timestamp_seconds', 'When the last message of this service came in (razorpay, clerk), or the last mail went out (mail)'),
      waiting: gauge('messages_waiting', 'Messages not worked off yet, mails not sent yet'),
      oldest: gauge('messages_oldest_seconds', 'How long the oldest of them has been waiting'),
      failed: gauge('messages_failed', 'Given up after every attempt: a person has to look'),
      okAt: gauge('check_ok_timestamp_seconds', 'The last time our books were compared with theirs to the end (razorpay: every 10 min, clerk: 30 min), or the mail server let us in (mail: 5 min)'),
      ok: gauge('check_ok', '1 = the last look went through, 0 = it could not look'),
      checked: gauge('check_looked_at', 'How many payments, accounts or mails were compared the last time'),
      repaired: gauge('check_repaired', 'What was missing and has been made up for, since the first look. Going up = messages get lost'),
      open: gauge('check_open', 'Differences that are still there: a person has to decide'),
      kinds: gauge('check_open_kind', 'The same by kind', 'kind'),
      counted: gauge('check_counted', 'What the last look counted besides', 'what'),
    };
  }

  /** A slow database must not hold /metrics up for longer than 2 s: the last numbers are sent then. */
  refresh(): Promise<void> {
    this.pending ??= this.load()
      .catch((e: Error) => this.log.warn(`numbers of the last scrape are kept: ${e.message.split('\n').at(-1)}`))
      .finally(() => (this.pending = null));
    return Promise.race([this.pending, new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref())]);
  }

  private async load() {
    const [messages, checks] = await Promise.all([
      this.prisma.$queryRaw<Messages[]>`
        SELECT s AS service, extract(epoch FROM max(w."receivedAt"))::float8 AS last,
          count(w."id") FILTER (WHERE w."handledAt" IS NULL AND w."nextAttemptAt" IS NOT NULL)::int AS waiting,
          COALESCE(extract(epoch FROM now() - min(w."receivedAt") FILTER (WHERE w."handledAt" IS NULL AND w."nextAttemptAt" IS NOT NULL)), 0)::float8 AS oldest,
          count(w."id") FILTER (WHERE w."handledAt" IS NULL AND w."nextAttemptAt" IS NULL)::int AS failed
        FROM unnest(ARRAY['razorpay', 'clerk']) s LEFT JOIN "WebhookEvent" w ON w."source" = s GROUP BY s
        UNION ALL
        SELECT 'mail', extract(epoch FROM max("sentAt"))::float8, count(*) FILTER (WHERE "status" IN ('pending', 'queued'))::int,
          COALESCE(extract(epoch FROM now() - min("createdAt") FILTER (WHERE "status" IN ('pending', 'queued'))), 0)::float8, count(*) FILTER (WHERE "status" = 'dead')::int
        FROM "MailLog"`,
      this.prisma.$queryRaw<Check[]>`
        SELECT "service", extract(epoch FROM "okAt")::float8 AS "okAt", "lastError" IS NULL AS ok, "checked", "repaired", "open", "detail" FROM "ServiceCheck"`,
    ]);
    for (const g of Object.values(this.g)) g.reset();
    for (const { service, last, waiting, oldest, failed } of messages) {
      if (last !== null) this.g.last.set({ service }, last);
      this.g.waiting.set({ service }, waiting);
      this.g.oldest.set({ service }, oldest);
      this.g.failed.set({ service }, failed);
    }
    for (const { service, okAt, ok, checked, repaired, open, detail } of checks) {
      if (okAt !== null) this.g.okAt.set({ service }, okAt);
      this.g.ok.set({ service }, ok ? 1 : 0);
      this.g.checked.set({ service }, checked);
      this.g.repaired.set({ service }, repaired);
      this.g.open.set({ service }, open);
      for (const [kind, n] of Object.entries(detail.open ?? {})) this.g.kinds.set({ service, kind }, n);
      for (const [what, n] of Object.entries(detail.also ?? {})) this.g.counted.set({ service, what }, n);
    }
  }
}
