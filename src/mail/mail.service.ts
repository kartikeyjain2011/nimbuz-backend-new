import { Global, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MetricsService } from '../metrics/metrics.service';
import { mailNumbers } from '../oci/mail-numbers';
import { ServiceChecks, type Difference, type Found } from '../outside/service-checks';
import { within } from '../outside/within';
import { PrismaService } from '../prisma/prisma.service';
import type { MailStatus } from '@prisma/client';
import type { Tx } from '../prisma/sql';
import { Lanes } from '../kafka/lanes';
import { MailKafka } from './mail.kafka';
import { InvoiceService } from '../invoices/invoice.service';
import { OciApiTransport, SmtpTransport, type MailTransport } from './mail.transport';

/** Files rendered when the mail is actually sent (so retries and Kafka redeliveries always carry them). */
export type MailFile = { kind: 'invoice'; id: string };
export type Mail = { to: string; subject: string; html: string; text: string; attachments?: MailFile[] };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
export const inr = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0 })}`;

/** Dark, single-column layout that renders in Gmail / Outlook (inline styles, tables only). */
export function layout(title: string, rows: [string, string][], body: string, cta?: { label: string; href: string }) {
  const table = rows.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0;border-collapse:collapse">${rows
        .map(
          ([k, v]) =>
            `<tr><td style="padding:10px 0;border-bottom:1px solid #262626;color:#8a8a8a;font-size:13px">${esc(k)}</td><td align="right" style="padding:10px 0;border-bottom:1px solid #262626;color:#fff;font-size:13px;font-weight:600">${esc(v)}</td></tr>`,
        )
        .join('')}</table>`
    : '';
  const button = cta
    ? `<a href="${esc(cta.href)}" style="display:inline-block;margin-top:8px;padding:12px 22px;background:#16A34A;color:#fff;text-decoration:none;border-radius:6px;font-weight:700;font-size:14px">${esc(cta.label)}</a>`
    : '';
  return `<!doctype html><html><body style="margin:0;background:#000;font-family:Segoe UI,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#0e0e0e;border:1px solid #1f1f1f;border-radius:12px;padding:32px">
<tr><td style="color:#fff;font-size:18px;font-weight:700;letter-spacing:6px">NIMBUS</td></tr>
<tr><td style="padding-top:24px;color:#fff;font-size:22px;font-weight:600">${esc(title)}</td></tr>
<tr><td style="padding-top:10px;color:#d0d0d0;font-size:14px;line-height:22px">${body}${table}${button}</td></tr>
<tr><td style="padding-top:28px;color:#666;font-size:11px">Nimbus Cloud Gaming · playnimbuz.com — you're receiving this because of a payment on your Nimbus account.</td></tr>
</table></td></tr></table></body></html>`;
}

/** Retry schedule after a failed send: 1 min, 5 min, 15 min, 1 h, 6 h, 12 h, 24 h, then dead. A mail outlives almost two days without a mail server. */
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 3600_000, 12 * 3600_000, 24 * 3600_000];
/** Sending may take this long, then the connection is cut … */
const SEND_MS = 45_000;
/** … long before another process may take the mail over: two never send the same one at the same time. */
const LEASE_MS = 2 * 60_000;
/** Handed to Kafka, but nobody has sent it after this long: then it goes out without Kafka. */
const KAFKA_BACK_MS = 30_000;
/** Mails on their way at the same time, per process. */
const LANES = 3;
/** Can we still sign in at the mail server? */
const CHECK_MS = 5 * 60_000;

/**
 * Transactional email through an outbox table (MailLog):
 *   put()      writes the mail as part of the change it is about: both exist or neither. Its key makes it exist once
 *   sendOnce() the same for a mail of its own. Neither waits for the mail server: a slow one delays no player and no payment
 *   drain()    sends what is due, in every API process, and tries again with growing pauses. Each delivery first takes the
 *              row for itself, so Kafka redeliveries, concurrent workers and several processes never send a mail twice. Only a
 *              process that dies between the server's "accepted" and our note of it can; then both carry the same Message-ID
 * With KAFKA_BROKERS the key travels through Kafka first (mail.kafka.ts), as long as Kafka is there. Without it nothing waits.
 * Transports: MAIL_TRANSPORT=smtp (OCI SMTP credential) | oci-api (OCI HTTPS API + OKE workload identity) | log.
 */
@Injectable()
export class MailService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(MailService.name);
  private readonly transport: MailTransport | null;
  private readonly from: string;
  private readonly stop = new AbortController();
  private worker?: NodeJS.Timeout;
  private readonly lanes = new Lanes(LANES);
  private run?: Promise<void>;
  private again = false;
  private closing = false;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly kafka: MailKafka,
    private readonly metrics: MetricsService,
    private readonly invoices: InvoiceService,
    private readonly checks: ServiceChecks,
  ) {
    this.from = config.get<string>('MAIL_FROM') ?? 'Nimbus <info@playnimbuz.com>';
    const mode = config.get<string>('MAIL_TRANSPORT') ?? (config.get('SMTP_HOST') ? 'smtp' : 'log');
    this.transport =
      mode === 'smtp'
        ? new SmtpTransport(this.from, { host: config.getOrThrow('SMTP_HOST'), port: Number(config.get('SMTP_PORT') ?? 587), user: config.getOrThrow('SMTP_USER'), pass: config.getOrThrow('SMTP_PASS') })
        : mode === 'oci-api'
          ? new OciApiTransport(this.from, config.getOrThrow('OCI_EMAIL_COMPARTMENT_ID'))
          : null;
  }

  get enabled() {
    return this.transport !== null;
  }

  onModuleInit() {
    this.log.log(`Mail transport: ${this.transport?.name ?? 'log only (set MAIL_TRANSPORT / SMTP_HOST)'}${this.kafka.enabled ? ' · via Kafka' : ''}`);
    // a mail server that lets us wait holds up other mails at most, nothing else that comes through Kafka
    this.kafka.read((key) => this.lanes.add(key, () => this.deliver(key).catch((e: Error) => this.log.error(`mail ${key}: ${e.message}`))));
    this.worker = setInterval(() => void this.drain(), Number(this.config.get('MAIL_WORKER_INTERVAL_MS') ?? 15_000));
    if (this.transport) this.checks.every('mail', CHECK_MS, () => this.compare());
  }

  async onModuleDestroy() {
    this.closing = true;
    clearInterval(this.worker);
    // what is under way may finish, but not hold the server up
    const enough = setTimeout(() => this.stop.abort(), 8_000);
    await Promise.all([this.run?.catch(() => {}), this.lanes.idle()]);
    clearTimeout(enough);
  }

  /** Write a mail into the outbox as part of a change. Call drain() once the change is saved. False = one with this key is there already. */
  async put(tx: Tx, key: string, mail: Mail): Promise<boolean> {
    const { count } = await tx.mailLog.createMany({
      data: [{ key, to: mail.to, subject: mail.subject, html: mail.html, text: mail.text, status: 'pending', ...(mail.attachments?.length && { attachments: mail.attachments }) }],
      skipDuplicates: true,
    });
    if (count) this.metrics.mailQueued.inc();
    return count === 1;
  }

  /** Queue a mail unless one with this key already exists. Returns false for duplicates. Doesn't wait until it is sent. */
  async sendOnce(key: string, mail: Mail): Promise<boolean> {
    const isNew = await this.put(this.prisma, key, mail);
    if (isNew) void this.drain();
    return isNew;
  }

  async has(key: string) {
    return !!(await this.prisma.mailLog.findUnique({ where: { key }, select: { key: true } }));
  }

  /** Hand a mail that is due to Kafka, or deliver it now. One that Kafka had before and nobody sent goes out directly. */
  private async dispatch({ key, status }: { key: string; status: MailStatus }) {
    if (this.kafka.running && status === 'pending') {
      // mark it queued *before* publishing: the consumer can receive the message within milliseconds
      const marked = await this.prisma.mailLog.updateMany({ where: { key, status: 'pending', nextAttemptAt: { lte: new Date() } }, data: { status: 'queued', nextAttemptAt: new Date(Date.now() + KAFKA_BACK_MS) } });
      if (!marked.count) return; // already sent / being sent
      try {
        await this.kafka.publish(key);
        return;
      } catch (e) {
        this.log.warn(`Kafka publish failed for ${key}, delivering directly: ${(e as Error).message}`);
      }
    }
    await this.deliver(key);
  }

  private async renderAttachments(files: MailFile[]) {
    return Promise.all(
      files.map(async (f) => {
        const inv = await this.invoices.get(f.id);
        return { filename: `Nimbus-Invoice-${inv.number.replace(/\//g, '-')}.pdf`, content: await this.invoices.render(inv), contentType: 'application/pdf' };
      }),
    );
  }

  /** Transport, queue health and recent failures — for diagnosing "emails aren't arriving" on a live server. */
  async status() {
    const [byStatus, failures, lastSent, check] = await Promise.all([
      this.prisma.mailLog.groupBy({ by: ['status'], _count: true }),
      this.prisma.mailLog.findMany({ where: { status: { in: ['pending', 'dead'] }, lastError: { not: null } }, orderBy: { updatedAt: 'desc' }, take: 10, select: { key: true, to: true, subject: true, status: true, attempts: true, lastError: true, updatedAt: true } }),
      this.prisma.mailLog.findFirst({ where: { status: 'sent' }, orderBy: { sentAt: 'desc' }, select: { subject: true, to: true, sentAt: true, lastError: true } }),
      this.prisma.serviceCheck.findUnique({ where: { service: 'mail' } }),
    ]);
    return {
      transport: this.transport?.name ?? 'none — emails are only logged (set MAIL_TRANSPORT + SMTP_* or OCI_EMAIL_COMPARTMENT_ID)',
      from: this.from,
      kafka: this.kafka.enabled ? (this.kafka.running ? 'running' : 'configured but not connected') : 'off',
      counts: Object.fromEntries(byStatus.map((s) => [s.status, s._count])),
      server: check && { lastSignIn: check.okAt, lastError: check.lastError, lastDay: (check.detail as { also?: object }).also },
      lastSent,
      recentFailures: failures,
    };
  }

  /** Send one outbox row (take it → send → mark). Safe to call any number of times for the same key. */
  async deliver(key: string) {
    const now = new Date();
    // claim it: a due "pending" row, or any "queued" row (handed to Kafka — its consumer delivers it right away).
    // The claim flips it to pending with a lease, so a duplicate Kafka delivery or a second worker can't send it again.
    const lease = await this.prisma.mailLog.updateMany({
      where: { key, OR: [{ status: 'pending', nextAttemptAt: { lte: now } }, { status: 'queued' }] },
      data: { status: 'pending', nextAttemptAt: new Date(now.getTime() + LEASE_MS) },
    });
    if (!lease.count) return; // already sent, dead, or another worker holds it
    const row = await this.prisma.mailLog.findUniqueOrThrow({ where: { key } });

    if (!this.transport) {
      this.log.warn(`[mail not sent — no transport] ${key}`);
      await this.prisma.mailLog.update({ where: { key }, data: { status: 'sent', sentAt: new Date(), lastError: 'no transport configured (logged only)' } });
      return;
    }

    const stop = this.metrics.mailSendSeconds.startTimer({ transport: this.transport.name });
    const cut = AbortSignal.any([AbortSignal.timeout(SEND_MS), this.stop.signal]);
    try {
      const domain = this.from.match(/@([^>\s]+)/)?.[1] ?? 'playnimbuz.com';
      const attachments = await this.renderAttachments((row.attachments as MailFile[] | null) ?? []);
      await within(SEND_MS + 5_000, this.transport.send({ to: row.to, subject: row.subject, html: row.html, text: row.text, messageId: `${key.replace(/[^\w.-]/g, '-')}@${domain}`, attachments }, cut), 'no answer from the mail server');
      await this.noteSent(key);
      this.metrics.mailSent.inc({ transport: this.transport.name });
    } catch (e) {
      const attempts = row.attempts + 1;
      const max = Number(this.config.get('MAIL_MAX_ATTEMPTS') ?? BACKOFF_MS.length + 1);
      const dead = attempts >= max, why = cut.aborted && !this.stop.signal.aborted ? `no answer from the mail server in ${SEND_MS / 1000} s` : (e as Error).message;
      await this.prisma.mailLog.update({
        where: { key },
        data: { status: dead ? 'dead' : 'pending', attempts, lastError: why.slice(0, 500), nextAttemptAt: new Date(Date.now() + BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)]) },
      });
      this.metrics.mailFailed.inc({ transport: this.transport.name, final: String(dead) });
      this.log[dead ? 'error' : 'warn'](`mail ${key} failed (attempt ${attempts}${dead ? ', giving up' : ''}): ${why}`);
    } finally {
      stop();
    }
  }

  /** The server has it. That must not get lost, or it goes out a second time: the database gets a few chances. */
  private async noteSent(key: string) {
    for (let i = 1; ; i++) {
      try {
        return await this.prisma.mailLog.update({ where: { key }, data: { status: 'sent', sentAt: new Date(), attempts: { increment: 1 }, lastError: null } });
      } catch (e) {
        if (i === 5) throw new Error(`sent, but it couldn't be noted: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 1_000 * i));
      }
    }
  }

  /** Everything that is due: new mails, failed ones whose pause is over, and those Kafka never delivered. */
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
        for (let due = await this.due(); due.length && !this.closing; due = await this.due()) {
          const lane = async () => {
            for (let m = due.shift(); m && !this.closing; m = due.shift()) await this.dispatch(m);
          };
          await Promise.all(Array.from({ length: LANES }, lane));
        }
        const [pending, dead] = await Promise.all([this.prisma.mailLog.count({ where: { status: { in: ['pending', 'queued'] } } }), this.prisma.mailLog.count({ where: { status: 'dead' } })]);
        this.metrics.mailOutboxPending.set(pending);
        this.metrics.mailOutboxDead.set(dead);
      } catch (e) {
        this.log.error(`mail worker: ${(e as Error).message}`);
      }
    } while (this.again && !this.closing);
  }

  private due() {
    return this.prisma.mailLog.findMany({ where: { status: { in: ['pending', 'queued'] }, nextAttemptAt: { lte: new Date() } }, orderBy: { nextAttemptAt: 'asc' }, take: 25, select: { key: true, status: true } });
  }

  /**
   * Would a mail go out right now? And does Oracle count as many as we do? A mail that bounced was "sent" for us; one more
   * than we sent means that somebody else sends in our name with this login.
   */
  async compare(): Promise<Found> {
    await within(40_000, this.transport?.check?.() ?? Promise.resolve(), 'no answer from the mail server');
    const open: Difference[] = [];
    // a day of whole hours, without the last one: Oracle's numbers come a few minutes late
    const to = new Date(Math.floor(Date.now() / 3600_000) * 3600_000 - 3600_000), from = new Date(to.getTime() - 24 * 3600_000);
    const ours = await this.prisma.mailLog.count({ where: { status: 'sent', sentAt: { gte: from, lt: to }, lastError: null } });
    const theirs = await mailNumbers(from, to).catch((e: Error) => void open.push({ kind: 'cannot_compare', note: e.message.slice(0, 200) }));
    if (theirs) {
      for (const [kind, n] of [['bounced', theirs.hardBounced], ['suppressed', theirs.suppressed], ['complaint', theirs.complaints]] as const) if (n) open.push({ kind, note: `${n} in the last day` });
      if (theirs.accepted !== ours) open.push({ kind: theirs.accepted > ours ? 'not_from_us' : 'not_arrived', note: `in the last day we sent ${ours}, Oracle took ${theirs.accepted}` });
    }
    return { checked: ours, repaired: 0, open, also: { sent: ours, ...theirs } };
  }
}

@Global()
@Module({ providers: [MailService, MailKafka], exports: [MailService] })
export class MailModule {}
