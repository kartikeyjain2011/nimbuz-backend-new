import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { Invoice, PlanId } from '@prisma/client';
import PDFDocument from 'pdfkit';
import { GST_RATE, PLANS } from '../common/plans';
import { PrismaService } from '../prisma/prisma.service';

/** Seller details printed on every invoice (same as the website footer). */
export const SELLER = {
  name: 'Lemonade Digital Media Technology Private Limited',
  brand: 'Nimbus Cloud Gaming',
  address: ['91 Spring Board, Jhandewalan', 'Delhi - 110055, India'],
  state: 'Delhi (07)',
  gstin: process.env.SELLER_GSTIN ?? '07AAECL7835P1ZT',
  cin: 'U72900DL2021PTC388171',
  email: 'hi@playnimbuz.com',
  phone: '+91 85880 00993',
  site: 'playnimbuz.com',
};

/** SAC for online content / OIDAR services (confirm with your CA). */
const SAC = process.env.INVOICE_SAC ?? '998439';

const IST = 'Asia/Kolkata';
const money = (paise: number) => `INR ${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (d: Date) => d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: IST });

/** Indian financial year label for a date: Apr 2026 – Mar 2027 → "2026-27". */
export function financialYear(d: Date) {
  const ist = new Date(d.getTime() + 5.5 * 3600_000);
  const y = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  return `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
}

/** Amount in words for the invoice ("Four Thousand Seven Hundred Nineteen Rupees Only"), Indian numbering. */
export function rupeesInWords(paise: number) {
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = (n: number) => (n < 20 ? ones[n] : `${tens[Math.floor(n / 10)]}${n % 10 ? ` ${ones[n % 10]}` : ''}`);
  const three = (n: number) => [Math.floor(n / 100) ? `${ones[Math.floor(n / 100)]} Hundred` : '', two(n % 100)].filter(Boolean).join(' ');
  const words = (n: number): string => {
    if (n === 0) return 'Zero';
    const parts: string[] = [];
    const crore = Math.floor(n / 1e7);
    const lakh = Math.floor((n % 1e7) / 1e5);
    const thousand = Math.floor((n % 1e5) / 1e3);
    const rest = n % 1e3;
    if (crore) parts.push(`${words(crore)} Crore`);
    if (lakh) parts.push(`${two(lakh)} Lakh`);
    if (thousand) parts.push(`${two(thousand)} Thousand`);
    if (rest) parts.push(three(rest));
    return parts.join(' ');
  };
  const r = Math.floor(paise / 100);
  const p = paise % 100;
  return `${words(r)} Rupees${p ? ` and ${two(p)} Paise` : ''} Only`;
}

export type InvoiceInput = {
  userId: string;
  orderId: string;
  paymentId: string;
  plan: PlanId;
  kind: 'purchase' | 'upgrade' | 'trial';
  totalPaise: number;
  billedName?: string | null;
  billedEmail?: string | null;
  billedPhone?: string | null;
  paymentMethod?: string | null;
  validUntil?: Date | null;
};

/** GST tax invoices for one-time plan purchases: numbering (per financial year) and PDF rendering. */
@Injectable()
export class InvoiceService {
  private readonly log = new Logger(InvoiceService.name);
  constructor(private readonly prisma: PrismaService) {}

  /** One invoice per order — calling again (browser verify + webhook) returns the same invoice. */
  async ensure(input: InvoiceInput): Promise<Invoice> {
    const existing = await this.prisma.invoice.findUnique({ where: { orderId: input.orderId } });
    if (existing) return existing;
    // prices are GST-inclusive: split the total back into taxable value + 18% IGST
    const taxable = Math.round(input.totalPaise / (1 + GST_RATE));
    const gst = input.totalPaise - taxable;
    const plan = PLANS[input.plan].name;
    const description =
      input.kind === 'trial'
        ? 'Nimbus Trial — one 10-minute cloud gaming session (one-time)'
        : input.kind === 'upgrade' ? `Nimbus ${plan} plan — upgrade (price difference for the remaining access period)` : `Nimbus ${plan} plan — cloud gaming access for 1 year (one-time)`;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.invoice.create({
          data: {
            number: `TMP-${input.orderId}`,
            userId: input.userId,
            orderId: input.orderId,
            paymentId: input.paymentId,
            plan: input.plan,
            kind: input.kind,
            description,
            billedName: input.billedName,
            billedEmail: input.billedEmail,
            billedPhone: input.billedPhone,
            total: input.totalPaise,
            taxable,
            gst,
            paymentMethod: input.paymentMethod,
            validUntil: input.validUntil,
          },
        });
        // the printed number uses the DB sequence, so it's gap-free per insert and unique
        return tx.invoice.update({ where: { id: row.id }, data: { number: `NB/${financialYear(row.issuedAt)}/${String(row.seq).padStart(6, '0')}` } });
      });
    } catch (e) {
      const again = await this.prisma.invoice.findUnique({ where: { orderId: input.orderId } }); // lost a race with the webhook
      if (again) return again;
      throw e;
    }
  }

  get(id: string) {
    return this.prisma.invoice.findUniqueOrThrow({ where: { id } });
  }

  forUser(userId: string) {
    return this.prisma.invoice.findMany({ where: { userId }, orderBy: { issuedAt: 'desc' } });
  }

  /** A4 GST tax invoice. */
  render(inv: Invoice): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Tax Invoice ${inv.number}`, Author: SELLER.name, Subject: 'Nimbus plan purchase' } });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const green = '#16A34A';
      const grey = '#555555';
      const line = '#DDDDDD';
      const W = doc.page.width - 96; // content width
      const L = 48;

      // header
      doc.rect(0, 0, doc.page.width, 6).fill(green);
      doc.fillColor('#111').font('Helvetica-Bold').fontSize(22).text('NIMBUS', L, 40, { characterSpacing: 5 });
      doc.font('Helvetica').fontSize(9).fillColor(grey).text(SELLER.brand, L, 68);
      doc.font('Helvetica-Bold').fontSize(16).fillColor('#111').text('TAX INVOICE', L, 40, { width: W, align: 'right' });
      doc.font('Helvetica').fontSize(9).fillColor(grey).text('Original for Recipient', L, 60, { width: W, align: 'right' });

      // invoice meta
      let y = 100;
      const meta: [string, string][] = [
        ['Invoice No.', inv.number],
        ['Invoice Date', day(inv.issuedAt)],
        ['Order ID', inv.orderId],
        ['Payment ID', inv.paymentId],
        ...(inv.paymentMethod ? ([['Payment Method', inv.paymentMethod.toUpperCase()]] as [string, string][]) : []),
      ];
      doc.fontSize(9);
      meta.forEach(([k, v], i) => {
        doc.fillColor(grey).font('Helvetica').text(k, L + W - 230, y + i * 14, { width: 90 });
        doc.fillColor('#111').font('Helvetica-Bold').text(v, L + W - 140, y + i * 14, { width: 140, align: 'right' });
      });

      // sold by
      doc.fillColor(green).font('Helvetica-Bold').fontSize(9).text('SOLD BY', L, y);
      doc.fillColor('#111').font('Helvetica-Bold').fontSize(10).text(SELLER.name, L, y + 14, { width: 260 });
      doc.font('Helvetica').fontSize(9).fillColor('#333');
      let sy = doc.y + 2;
      for (const t of [...SELLER.address, `State: ${SELLER.state}`, `GSTIN: ${SELLER.gstin}`, `CIN: ${SELLER.cin}`, `${SELLER.email} · ${SELLER.phone}`]) {
        doc.text(t, L, sy, { width: 260 });
        sy = doc.y + 1;
      }

      // billed to
      y = Math.max(sy, y + 14 * meta.length) + 16;
      doc.moveTo(L, y).lineTo(L + W, y).strokeColor(line).stroke();
      y += 12;
      doc.fillColor(green).font('Helvetica-Bold').fontSize(9).text('BILLED TO', L, y);
      doc.fillColor('#111').font('Helvetica-Bold').fontSize(10).text(inv.billedName || 'Nimbus customer', L, y + 14);
      doc.font('Helvetica').fontSize(9).fillColor('#333').text(inv.billedEmail ?? '', L, doc.y + 1);
      if (inv.billedPhone) doc.text(inv.billedPhone, L, doc.y + 1);
      doc.text('Place of supply: India · Unregistered (B2C)', L, doc.y + 1);
      y = doc.y + 18;

      // line items table
      const cols = [
        { h: '#', w: 22, a: 'left' as const },
        { h: 'Description', w: W - 22 - 60 - 40 - 100, a: 'left' as const },
        { h: 'SAC', w: 60, a: 'left' as const },
        { h: 'Qty', w: 40, a: 'right' as const },
        { h: 'Taxable value', w: 100, a: 'right' as const },
      ];
      doc.rect(L, y, W, 22).fill('#F3F4F6');
      let x = L;
      doc.fillColor('#111').font('Helvetica-Bold').fontSize(9);
      cols.forEach((c) => {
        doc.text(c.h, x + 6, y + 7, { width: c.w - 12, align: c.a });
        x += c.w;
      });
      y += 22;
      const validity = !inv.validUntil
        ? ''
        : inv.kind === 'trial'
          ? `Use by ${day(inv.validUntil)}. Single session; ends automatically when the time is up. Non-refundable.`
          : `Access valid until ${day(inv.validUntil)}. 100 gaming hours per month. Non-refundable; does not renew.`;
      const rowValues = ['1', `${inv.description}\n${validity}`, SAC, '1', money(inv.taxable)];
      x = L;
      doc.font('Helvetica').fontSize(9).fillColor('#222');
      const rowTop = y + 8;
      let rowBottom = rowTop;
      cols.forEach((c, i) => {
        doc.text(rowValues[i], x + 6, rowTop, { width: c.w - 12, align: c.a });
        rowBottom = Math.max(rowBottom, doc.y);
        x += c.w;
      });
      y = rowBottom + 10;
      doc.moveTo(L, y).lineTo(L + W, y).strokeColor(line).stroke();

      // totals
      y += 10;
      const totals: [string, string, boolean?][] = [
        ['Taxable value', money(inv.taxable)],
        [`IGST @ ${Math.round(GST_RATE * 100)}%`, money(inv.gst)],
        ['Total (incl. GST)', money(inv.total), true],
      ];
      totals.forEach(([k, v, bold]) => {
        if (bold) {
          doc.rect(L + W - 250, y - 4, 250, 22).fill('#ECFDF3');
          doc.fillColor(green);
        } else doc.fillColor('#333');
        doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 9).text(k, L + W - 240, y, { width: 120 });
        doc.text(v, L + W - 130, y, { width: 120, align: 'right' });
        y += bold ? 24 : 16;
      });
      doc.fillColor('#333').font('Helvetica-Oblique').fontSize(9).text(`Amount in words: ${rupeesInWords(inv.total)}`, L, y + 4, { width: W });
      y = doc.y + 10;
      doc.font('Helvetica').fontSize(9).fillColor(grey).text('Amount paid in full via Razorpay. Tax payable on reverse charge: No.', L, y, { width: W });

      // footer
      // keep everything above the bottom margin, or pdfkit starts a second page
      const fy = doc.page.height - 140;
      doc.moveTo(L, fy).lineTo(L + W, fy).strokeColor(line).stroke();
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#111').text(`For ${SELLER.name}`, L, fy + 12, { width: W, align: 'right' });
      doc.font('Helvetica').fontSize(8).fillColor(grey).text('Authorised Signatory', L, fy + 26, { width: W, align: 'right' });
      doc.text('This is a computer-generated invoice and does not require a physical signature.', L, fy + 46, { width: W, align: 'center' });
      doc.text(`${SELLER.site} · ${SELLER.email} · ${SELLER.phone} · Terms: ${SELLER.site}/terms · Refund policy: ${SELLER.site}/refund-policy`, L, fy + 60, { width: W, align: 'center' });
      doc.rect(0, doc.page.height - 6, doc.page.width, 6).fill(green);

      doc.end();
      this.log.debug(`rendered ${inv.number}`);
    });
  }
}

@Global()
@Module({ providers: [InvoiceService], exports: [InvoiceService] })
export class InvoiceModule {}
