import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';

// Runtime uses DATABASE_URL. For Neon, use the direct endpoint of the same branch
// for Prisma CLI operations. Never follow a stale cloud URL from a local checkout.
const runtime = new URL(env('DATABASE_URL'));
const direct = process.env.DIRECT_URL?.trim();
if (direct) {
  const target = new URL(direct);
  const host = runtime.hostname.replace(/-pooler(?=\..*\.neon\.tech$)/, '');
  if (
    target.hostname !== host ||
    (target.port || '5432') !== (runtime.port || '5432') ||
    target.pathname !== runtime.pathname ||
    (target.searchParams.get('schema') || 'public') !==
      (runtime.searchParams.get('schema') || 'public')
  ) {
    throw new Error(
      'DIRECT_URL must point to the same Postgres endpoint, database and schema as DATABASE_URL (without -pooler).',
    );
  }
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations', seed: 'tsx prisma/seed.ts' },
  datasource: { url: direct || env('DATABASE_URL') },
});
