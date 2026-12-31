import { describe, expect, it, vi } from 'vitest';
import { TrialController } from './subscriptions.module';

const make = (mode?: string) => {
  const checkout = vi.fn(async () => ({ orderId: 'order_1' }));
  return { checkout, controller: new TrialController({ checkout } as never, { get: (k: string) => (k === 'WAITLIST_MODE' ? mode : undefined) } as never) };
};

describe('buying a trial', () => {
  it('is refused before launch, and no order is made', () => {
    const { checkout, controller } = make('true');
    expect(() => controller.checkout({ userId: 'u' } as never)).toThrow(/open yet/);
    expect(checkout).not.toHaveBeenCalled();
  });

  it('works once the waitlist is off', async () => {
    for (const mode of [undefined, 'false']) await expect(make(mode).controller.checkout({ userId: 'u' } as never)).resolves.toEqual({ orderId: 'order_1' });
  });
});
