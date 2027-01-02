/** Waits for something at most this long. What it was waiting for may still happen afterwards. */
export async function within<T>(ms: number, work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`${what} after ${ms / 1000} s`)), ms)));
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Why something failed, for the people who run this. What customers read says less: the real reason is its `cause`. */
export const reason = (e: unknown) => ((e as { cause?: Error }).cause?.message ?? (e as Error).message ?? String(e)).slice(0, 500);
