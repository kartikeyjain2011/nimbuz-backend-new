import { Prisma } from '@prisma/client';

/** The client inside a transaction. */
export type Tx = Prisma.TransactionClient;

/** A length of time for raw SQL: `now() - ${ms(5000)}`. */
export const ms = (n: number) => Prisma.sql`(${n}::float8 * interval '1 millisecond')`;

type PrismaErrorLike = { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } } };

/** The Postgres error code behind a Prisma error: 23505 = a unique index refused the row. */
export function pgCode(e: unknown): string | undefined {
  const x = e as PrismaErrorLike | undefined;
  return x?.meta?.driverAdapterError?.cause?.originalCode ?? x?.meta?.code ?? (x?.code === 'P2002' ? '23505' : x?.code === 'P2034' ? '40001' : undefined);
}

/** Another process got in the way (deadlock or serialization failure): nothing was changed, so do it again. */
const TRY_AGAIN = new Set(['40001', '40P01']);

export async function retrying<T>(work: () => Promise<T>, tries = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await work();
    } catch (e) {
      if (i >= tries || !TRY_AGAIN.has(pgCode(e) ?? '')) throw e;
      await new Promise((r) => setTimeout(r, 20 * i + Math.random() * 40));
    }
  }
}
