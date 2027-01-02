import type { KafkaJS as Kafka } from '@confluentinc/kafka-javascript';
import { KafkaJS } from '@confluentinc/kafka-javascript';
import type { ConfigService } from '@nestjs/config';

export const kafkaEnabled = (config: ConfigService) => !!config.get<string>('KAFKA_BROKERS')?.trim();

/** Confluent Cloud (SASL_SSL + API key), or any other Kafka, from the KAFKA_* settings. */
export function kafkaClient(config: ConfigService, logger?: Kafka.Logger) {
  const user = config.get<string>('KAFKA_SASL_USERNAME');
  return new KafkaJS.Kafka({
    kafkaJS: {
      clientId: 'nimbus-api',
      brokers: config
        .getOrThrow<string>('KAFKA_BROKERS')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      ssl: (config.get<string>('KAFKA_SSL') ?? (user ? 'true' : 'false')) === 'true',
      ...(user && {
        sasl: {
          mechanism: (config.get<string>('KAFKA_SASL_MECHANISM') ?? 'plain').toLowerCase() as 'plain',
          username: user,
          password: config.getOrThrow<string>('KAFKA_SASL_PASSWORD'),
        },
      }),
      // one try per connect(): who calls it decides when to try again
      retry: { retries: 0 },
      ...(logger ? { logger } : { logLevel: KafkaJS.logLevel.ERROR }),
    },
    // left to itself it knocks two or three times a second for as long as the other side is away
    'reconnect.backoff.ms': 1_000,
    'reconnect.backoff.max.ms': 15_000,
    'socket.timeout.ms': 20_000,
    'socket.keepalive.enable': true,
  });
}

/**
 * Confluent Cloud doesn't create topics by itself. Makes a missing one; true = it was made now. Where the key may only read and
 * write (live), the topics are made by hand and KAFKA_CREATE_TOPICS=false.
 */
export async function ensureTopics(kafka: Kafka.Kafka, topics: { topic: string; numPartitions: number }[]) {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const there = await admin.listTopics(), missing = topics.filter((t) => !there.includes(t.topic));
    if (missing.length) await admin.createTopics({ topics: missing });
    return missing.map((t) => t.topic);
  } finally {
    await admin.disconnect().catch(() => {});
  }
}
