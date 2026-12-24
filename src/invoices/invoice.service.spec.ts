import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Invoice } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { financialYear, InvoiceService, rupeesInWords } from './invoice.service';

describe('invoice helpers', () => {
  it('financial year runs April to March (IST)', () => {
    expect(financialYear(new Date('2026-12-12T08:00:00Z'))).toBe('2026-27');
    expect(financialYear(new Date('2027-03-31T10:00:00Z'))).toBe('2026-27');
    expect(financialYear(new Date('2027-03-31T19:00:00Z'))).toBe('2027-28'); // 1 Apr 00:30 IST
  });

  it('amount in words uses Indian numbering', () => {
    expect(rupeesInWords(471900)).toBe('Four Thousand Seven Hundred Nineteen Rupees Only');
    expect(rupeesInWords(1120900)).toBe('Eleven Thousand Two Hundred Nine Rupees Only');
    expect(rupeesInWords(12345650)).toBe('One Lakh Twenty Three Thousand Four Hundred Fifty Six Rupees and Fifty Paise Only');
  });
});

describe('invoice PDF', () => {
  it('renders a GST tax invoice', async () => {
    const svc = new InvoiceService(null as never);
    const inv: Invoice = {
      id: 'inv_1',
      seq: 1,
      number: 'NB/2026-27/000001',
      userId: 'u1',
      orderId: 'order_ABC123',
      paymentId: 'pay_XYZ789',
      plan: 'standard',
      kind: 'purchase',
      description: 'Nimbus Standard plan — cloud gaming access for 1 year (one-time)',
      billedName: 'Ayan Pakhira',
      billedEmail: 'ayan@example.com',
      total: 471900,
      taxable: 399915,
      gst: 71985,
      paymentMethod: 'upi',
      validUntil: new Date('2027-12-12T00:00:00Z'),
      issuedAt: new Date('2026-12-12T08:00:00Z'),
    };
    const pdf = await svc.render(inv);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(2000);
    writeFileSync(join(tmpdir(), 'nimbus-sample-invoice.pdf'), pdf); // handy for eyeballing the layout
  });
});
