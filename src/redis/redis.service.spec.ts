import { ConfigService } from '@nestjs/config';
import { expect, it, vi } from 'vitest';
import { RedisService, UpstashThrottlerStorage } from './redis.service';

it('scopes both rate counters and blocks to the same environment as the cache', async () => {
  const redis = new RedisService(
    new ConfigService({
      REDIS_KEY_PREFIX: 'test:',
      UPSTASH_REDIS_REST_URL: '',
    }),
  );
  const pipeline = {
    pttl: vi.fn().mockReturnThis(),
    incr: vi.fn().mockReturnThis(),
    pexpire: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue([-2, 2, 0, 5000]),
  };
  const client = { pipeline: () => pipeline, set: vi.fn() };
  vi.spyOn(redis, 'attempt').mockImplementation(async (work) => ({
    value: await work(client as never),
  }));
  const storage = new UpstashThrottlerStorage(redis);
  const result = await storage.increment('route', 6000, 1, 0, 'default');
  expect(result.isBlocked).toBe(true);
  expect(pipeline.pttl.mock.calls).toEqual([
    ['test:nimbus:rl:block:default:route'],
    ['test:nimbus:rl:default:route'],
  ]);
  expect(pipeline.incr).toHaveBeenCalledWith('test:nimbus:rl:default:route');
  expect(pipeline.pexpire).toHaveBeenCalledWith(
    'test:nimbus:rl:default:route',
    6000,
    'NX',
  );
  expect(client.set).toHaveBeenCalledWith(
    'test:nimbus:rl:block:default:route',
    1,
    { px: 5000 },
  );
});
