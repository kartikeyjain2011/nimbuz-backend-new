import { Global, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MetricsService } from '../metrics/metrics.service';
import { PrismaService } from '../prisma/prisma.service';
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

/** Retry schedule after a failed send: 1 min, 5 min, 15 min, 1 h, 6 h, then dead. */
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
const LEASE_MS = 2 * 60_000; // a delivery in progress holds the row this long
const KAFKA_REDELIVER_MS = 10 * 60_000; // queued but never sent (consumer down) → re-publish

/**
 * Transactional email through an outbox table (MailLog):
 *   sendOnce() stores the mail (key = idempotency key) and either delivers it right away or, with KAFKA_BROKERS set,
 *   publishes it to Kafka where a consumer delivers it. A worker retries failures with backoff, and every delivery
 *   leases the row first, so Kafka redeliveries / concurrent workers / multiple pods never send a mail twice.
 * Transports: MAIL_TRANSPORT=smtp (OCI SMTP credential) | oci-api (OCI HTTPS API + OKE workload identity) | log.
 */
@Injectable()
export class MailService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(MailService.name);
  private readonly transport: MailTransport | null;
  private readonly from: string;
  private worker?: NodeJS.Timeout;
  private draining = false;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly kafka: MailKafka,
    private readonly metrics: MetricsService,
    private readonly invoices: InvoiceService,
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

  async onModuleInit() {
    this.log.log(`Mail transport: ${this.transport?.name ?? 'log only (set MAIL_TRANSPORT / SMTP_HOST)'}${this.kafka.enabled ? ' · via Kafka' : ''}`);
    if (this.kafka.enabled) await this.kafka.start((key) => this.deliver(key)).catch((e) => this.log.error(`Kafka start failed, falling back to direct delivery: ${(e as Error).message}`));
    this.worker = setInterval(() => void this.drain(), Number(this.config.get('MAIL_WORKER_INTERVAL_MS') ?? 15_000));
  }

  async onModuleDestroy() {
    clearInterval(this.worker);
    await this.kafka.stop();
    this.transport?.close?.();
  }

  /** Queue a mail unless one with this key already exists. Returns false for duplicates. */
  async sendOnce(key: string, mail: Mail): Promise<boolean> {
    try {
      await this.prisma.mailLog.create({
        data: { key, to: mail.to, subject: mail.subject, html: mail.html, text: mail.text, status: 'pending', ...(mail.attachments?.length && { attachments: mail.attachments }) },
      });
    } catch {
      return false;
    }
    this.metrics.mailQueued.inc();
    await this.dispatch(key);
    return true;
  }

  /** Hand a queued mail to Kafka, or deliver it now. */
  private async dispatch(key: string) {
    if (this.kafka.running) {
      // mark it queued *before* publishing: the consumer can receive the message within milliseconds
      const marked = await this.prisma.mailLog.updateMany({ where: { key, status: 'pending' }, data: { status: 'queued', nextAttemptAt: new Date(Date.now() + KAFKA_REDELIVER_MS) } });
      if (!marked.count) return; // already sent / being sent
      try {
        await this.kafka.publish(key);
        return;
      } catch (e) {
        this.log.warn(`Kafka publish failed for ${key}, delivering directly: ${(e as Error).message}`);
        await this.prisma.mailLog.updateMany({ where: { key, status: 'queued' }, data: { status: 'pending', nextAttemptAt: new Date() } });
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
    const [byStatus, failures, lastSent] = await Promise.all([
      this.prisma.mailLog.groupBy({ by: ['status'], _count: true }),
      this.prisma.mailLog.findMany({ where: { status: { in: ['pending', 'dead'] }, lastError: { not: null } }, orderBy: { updatedAt: 'desc' }, take: 10, select: { key: true, to: true, subject: true, status: true, attempts: true, lastError: true, updatedAt: true } }),
      this.prisma.mailLog.findFirst({ where: { status: 'sent' }, orderBy: { sentAt: 'desc' }, select: { subject: true, to: true, sentAt: true, lastError: true } }),
    ]);
    return {
      transport: this.transport?.name ?? 'none — emails are only logged (set MAIL_TRANSPORT + SMTP_* or OCI_EMAIL_COMPARTMENT_ID)',
      from: this.from,
      kafka: this.kafka.enabled ? (this.kafka.running ? 'running' : 'configured but not connected') : 'off',
      counts: Object.fromEntries(byStatus.map((s) => [s.status, s._count])),
      lastSent,
      recentFailures: failures,
    };
  }

  /** Send one outbox row (lease → send → mark). Safe to call any number of times for the same key. */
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
      this.log.warn(`[mail not sent — no transport] "${row.subject}" → ${row.to}`);
      await this.prisma.mailLog.update({ where: { key }, data: { status: 'sent', sentAt: new Date(), lastError: 'no transport configured (logged only)' } });
      return;
    }

    const stop = this.metrics.mailSendSeconds.startTimer({ transport: this.transport.name });
    try {
      const domain = this.from.match(/@([^>\s]+)/)?.[1] ?? 'playnimbuz.com';
      const attachments = await this.renderAttachments((row.attachments as MailFile[] | null) ?? []);
      await this.transport.send({ to: row.to, subject: row.subject, html: row.html, text: row.text, messageId: `${key.replace(/[^\w.-]/g, '-')}@${domain}`, attachments });
      await this.prisma.mailLog.update({ where: { key }, data: { status: 'sent', sentAt: new Date(), attempts: { increment: 1 }, lastError: null } });
      this.metrics.mailSent.inc({ transport: this.transport.name });
    } catch (e) {
      const attempts = row.attempts + 1;
      const max = Number(this.config.get('MAIL_MAX_ATTEMPTS') ?? BACKOFF_MS.length + 1);
      const dead = attempts >= max;
      await this.prisma.mailLog.update({
        where: { key },
        data: { status: dead ? 'dead' : 'pending', attempts, lastError: (e as Error).message.slice(0, 500), nextAttemptAt: new Date(Date.now() + BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)]) },
      });
      this.metrics.mailFailed.inc({ transport: this.transport.name, final: String(dead) });
      this.log[dead ? 'error' : 'warn'](`mail "${row.subject}" → ${row.to} failed (attempt ${attempts}${dead ? ', giving up' : ''}): ${(e as Error).message}`);
    } finally {
      stop();
    }
  }

  /** Worker: retry due failures and re-dispatch mails Kafka never delivered. */
  async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      const due = await this.prisma.mailLog.findMany({ where: { status: { in: ['pending', 'queued'] }, nextAttemptAt: { lte: new Date() } }, orderBy: { nextAttemptAt: 'asc' }, take: 25, select: { key: true, status: true } });
      for (const m of due) {
        if (m.status === 'queued') await this.prisma.mailLog.updateMany({ where: { key: m.key, status: 'queued' }, data: { status: 'pending' } });
        await this.dispatch(m.key);
      }
      const [pending, dead] = await Promise.all([this.prisma.mailLog.count({ where: { status: { in: ['pending', 'queued'] } } }), this.prisma.mailLog.count({ where: { status: 'dead' } })]);
      this.metrics.mailOutboxPending.set(pending);
      this.metrics.mailOutboxDead.set(dead);
    } catch (e) {
      this.log.error(`mail worker: ${(e as Error).message}`);
    } finally {
      this.draining = false;
    }
  }
}

@Global()
@Module({ providers: [MailService, MailKafka], exports: [MailService] })
export class MailModule {}
