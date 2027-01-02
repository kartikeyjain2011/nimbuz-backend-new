import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KafkaLink } from './kafka-link.service';

// Opt in with a Kafka of your own: TEST_KAFKA_BROKERS=127.0.0.1:9092, and TEST_KAFKA_USERNAME / TEST_KAFKA_PASSWORD if it wants them.
const brokers = process.env.TEST_KAFKA_BROKERS;

describe.skipIf(!brokers)('the connection to Kafka', () => {
  const run = randomUUID().slice(0, 8), made: KafkaLink[] = [];
  const env = (o: Record<string, string> = {}) => ({ KAFKA_BROKERS: brokers!, KAFKA_SSL: 'false', KAFKA_ACTIVITY_GROUP_ID: `test-${run}`, ...(process.env.TEST_KAFKA_USERNAME && { KAFKA_SASL_USERNAME: process.env.TEST_KAFKA_USERNAME, KAFKA_SASL_PASSWORD: process.env.TEST_KAFKA_PASSWORD! }), ...o });
  const link = (o?: Record<string, string>) => {
    const l = new KafkaLink(new ConfigService(env(o)));
    made.push(l);
    return l;
  };
  afterEach(() => Promise.all(made.splice(0).map((l) => l.onModuleDestroy())));

  it('makes missing topics, carries messages there and back, each to one process, and knows that it is connected', async () => {
    const got: string[] = [], links = [link(), link()], topics = [`test.${run}.play`, `test.${run}.mail`];
    for (const l of links) for (const t of topics) l.read(t, 1, async (m) => void got.push(`${t} ${m.key} ${m.value}`));
    links.forEach((l) => l.onApplicationBootstrap());
    await vi.waitFor(() => expect(links.map((l) => l.up)).toEqual([true, true]), { timeout: 45_000, interval: 200 });
    await links[0].send(topics[0], [{ key: 'a', value: '1' }, { key: 'a', value: '2' }]);
    await links[1].send(topics[1], [{ key: 'b', value: '3' }]);
    await vi.waitFor(() => expect(got).toHaveLength(3), { timeout: 10_000 });
    expect(got.filter((g) => g.startsWith(topics[0]))).toEqual([`${topics[0]} a 1`, `${topics[0]} a 2`]);
    expect(links[0].state).toMatchObject({ up: true, problem: null });
  }, 70_000);

  it('a Kafka that is not there: says so, refuses at once, and stops quickly', async () => {
    const l = link({ KAFKA_BROKERS: '127.0.0.1:9', KAFKA_CREATE_TOPICS: 'false' });
    l.read('x', 1, async () => {});
    l.onApplicationBootstrap();
    await expect(l.send('x', [{ key: 'a', value: '1' }])).rejects.toThrow();
    expect([l.enabled, l.open('x'), l.up]).toEqual([true, false, false]);
    const from = Date.now();
    await l.onModuleDestroy();
    expect(Date.now() - from).toBeLessThan(6_000);
  }, 20_000);
});

it('is off, and nobody notices, when it is not set up', async () => {
  const l = new KafkaLink(new ConfigService({ KAFKA_BROKERS: '' }));
  l.read('x', 1, async () => {});
  l.onApplicationBootstrap();
  expect([l.enabled, l.open('x'), l.up]).toEqual([false, false, false]);
  await l.onModuleDestroy();
});
