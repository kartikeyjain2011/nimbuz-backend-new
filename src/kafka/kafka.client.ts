import { AdminClient, KafkaJS, type GlobalConfig } from '@confluentinc/kafka-javascript';
import type { ConfigService } from '@nestjs/config';

export const kafkaEnabled = (config: ConfigService) => !!config.get<string>('KAFKA_BROKERS')?.trim();

/** Confluent Cloud (SASL_SSL + API key), or any other Kafka, from the KAFKA_* settings. */
export function kafkaClient(config: ConfigService) {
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
      logLevel: KafkaJS.logLevel.ERROR,
    },
  });
}

/** librdkafka settings for the same cluster. Used when the KafkaJS admin cannot grow a topic. */
export function rdkafkaConfig(config: ConfigService): GlobalConfig {
  const user = config.get<string>('KAFKA_SASL_USERNAME');
  const ssl = (config.get<string>('KAFKA_SSL') ?? (user ? 'true' : 'false')) === 'true';
  return {
    'bootstrap.servers': config.getOrThrow<string>('KAFKA_BROKERS'),
    'security.protocol': ssl ? 'sasl_ssl' : 'plaintext',
    ...(user && {
      'sasl.mechanisms': 'PLAIN' as const,
      'sasl.username': user,
      'sasl.password': config.getOrThrow<string>('KAFKA_SASL_PASSWORD'),
    }),
  };
}

/**
 * Confluent Cloud doesn't create topics by itself. Make the topic on first use, and raise the partition
 * count when it is still below the one we want. Returns true when the topic was created now.
 */
export async function ensureTopic(kafka: KafkaJS.Kafka, topic: string, numPartitions: number, config?: ConfigService) {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const names = await admin.listTopics();
    if (!names.includes(topic)) {
      await admin.createTopics({ topics: [{ topic, numPartitions }] });
      return true;
    }
    const [meta] = await admin.fetchTopicMetadata({ topics: [topic] });
    const have = meta?.partitions?.length ?? 0;
    if (have > 0 && have < numPartitions && config) await growTopic(config, topic, numPartitions);
    return false;
  } finally {
    await admin.disconnect().catch(() => {});
  }
}

function growTopic(config: ConfigService, topic: string, numPartitions: number) {
  const admin = AdminClient.create(rdkafkaConfig(config));
  return new Promise<void>((resolve, reject) => {
    admin.createPartitions(topic, numPartitions, 10_000, (err) => {
      admin.disconnect();
      if (err) reject(err);
      else resolve();
    });
  });
}
