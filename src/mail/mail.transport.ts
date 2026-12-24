import { EmailDPClient } from 'oci-emaildataplane';
import { SubmitRawEmailRequest } from 'oci-emaildataplane/lib/request';
import { createTransport, type Transporter } from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { ociAuth, ociRegion } from '../oci/oci-auth';

export type MailAttachment = { filename: string; content: Buffer; contentType: string };
export type OutgoingMail = { to: string; subject: string; html: string; text: string; messageId: string; attachments?: MailAttachment[] };

export interface MailTransport {
  readonly name: string;
  send(mail: OutgoingMail): Promise<void>;
  close?(): void;
}

/** "Nimbus <info@playnimbuz.com>" → { name, email } */
export const parseFrom = (from: string) => {
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  return m ? { name: m[1].trim() || undefined, email: m[2].trim() } : { name: undefined, email: from.trim() };
};

/** OCI Email Delivery over SMTP (SMTP credential of an IAM user). */
export class SmtpTransport implements MailTransport {
  readonly name = 'smtp';
  private readonly t: Transporter;
  constructor(
    private readonly from: string,
    opts: { host: string; port: number; user: string; pass: string },
  ) {
    this.t = createTransport({
      host: opts.host,
      port: opts.port,
      secure: opts.port === 465,
      requireTLS: true,
      auth: { user: opts.user, pass: opts.pass },
      pool: true,
      maxConnections: 3,
      connectionTimeout: 10_000,
      socketTimeout: 20_000,
    });
  }
  async send(m: OutgoingMail) {
    await this.t.sendMail({
      from: this.from,
      to: m.to,
      subject: m.subject,
      html: m.html,
      text: m.text,
      messageId: `<${m.messageId}>`,
      replyTo: process.env.MAIL_REPLY_TO || undefined,
      attachments: m.attachments,
    });
  }
  close() {
    this.t.close();
  }
}

/**
 * OCI Email Delivery HTTPS submission API, signed with the pod's OKE workload identity (or another OCI_AUTH mode),
 * so no SMTP password is stored anywhere. Needs OCI_EMAIL_COMPARTMENT_ID (compartment of the approved sender) and an
 * IAM policy like: Allow any-user to use email-family in compartment <c> where all { request.principal.type = 'workload', ... }
 */
export class OciApiTransport implements MailTransport {
  readonly name = 'oci-api';
  private client?: EmailDPClient;
  constructor(
    private readonly from: string,
    private readonly compartmentId: string,
  ) {}
  private async dp() {
    if (!this.client) {
      const client = new EmailDPClient({ authenticationDetailsProvider: await ociAuth() });
      if (process.env.OCI_EMAIL_ENDPOINT) client.endpoint = process.env.OCI_EMAIL_ENDPOINT; // e.g. https://cell0.submit.email.ap-mumbai-1.oci.oraclecloud.com
      else client.region = ociRegion();
      this.client = client;
    }
    return this.client;
  }
  async send(m: OutgoingMail) {
    const sender = parseFrom(this.from);
    if (m.attachments?.length) {
      // the JSON submit API has no attachments: build the full MIME message and use the raw endpoint
      const raw = await new MailComposer({
        from: this.from,
        to: m.to,
        subject: m.subject,
        html: m.html,
        text: m.text,
        messageId: `<${m.messageId}>`,
        replyTo: process.env.MAIL_REPLY_TO || undefined,
        attachments: m.attachments,
      })
        .compile()
        .build();
      await (await this.dp()).submitRawEmail({ contentType: SubmitRawEmailRequest.ContentType.MessageRfc822, compartmentId: this.compartmentId, sender: sender.email, recipients: [m.to], rawMessage: raw });
      return;
    }
    const replyTo = process.env.MAIL_REPLY_TO ? [parseFrom(process.env.MAIL_REPLY_TO)] : undefined;
    await (await this.dp()).submitEmail({
      submitEmailDetails: {
        messageId: m.messageId,
        sender: { senderAddress: sender, compartmentId: this.compartmentId },
        recipients: { to: [{ email: m.to }] },
        subject: m.subject,
        bodyHtml: m.html,
        bodyText: m.text,
        ...(replyTo && { replyTo }),
      },
    });
  }
}
