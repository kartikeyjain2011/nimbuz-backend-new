// Send one test email through OCI Email Delivery using the SMTP_* / MAIL_FROM values in .env
// usage: node --env-file=.env scripts/mail-test.mjs you@example.com
import { createTransport } from 'nodemailer';

const to = process.argv[2];
if (!to) throw new Error('usage: node --env-file=.env scripts/mail-test.mjs you@example.com');
for (const k of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM']) if (!process.env[k]) throw new Error(`${k} is not set in .env`);

const port = Number(process.env.SMTP_PORT ?? 587);
const t = createTransport({ host: process.env.SMTP_HOST, port, secure: port === 465, requireTLS: true, auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });

await t.verify();
console.log(`SMTP login OK (${process.env.SMTP_HOST}:${port})`);
const info = await t.sendMail({ from: process.env.MAIL_FROM, to, subject: 'Nimbus test email (OCI Email Delivery)', text: 'If you can read this, OCI mail is working.' });
console.log(`accepted by OCI: ${info.accepted.join(', ')}  ·  message id ${info.messageId}`);
