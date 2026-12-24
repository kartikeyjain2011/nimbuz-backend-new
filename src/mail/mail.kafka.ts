import { KafkaJS } from '@confluentinc/kafka-javascript';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Confluent Kafka relay for the mail outbox (optional — on when KAFKA_BROKERS is set).
 * The outbox publishes only the mail key; the consumer looks the row up and delivers it, so message bodies
 * (customer emails, receipts) never sit in Kafka. Works with Confluent Cloud (SASL_SSL + API key) or OCI Streaming.
 */
@Injectable()
export class MailKafka {
  private readonly log = new Logger(MailKafka.name);
  private producer?: KafkaJS.Producer;
  private consumer?: KafkaJS.Consumer;
  running = false;

  constructor(private readonly config: ConfigService) {}

  get enabled() {
    return !!this.config.get<string>('KAFKA_BROKERS');
  }

  private get topic() {
    return this.config.get<string>('KAFKA_MAIL_TOPIC') ?? 'nimbus.mail';
  }

  private client() {
    const user = this.config.get<string>('KAFKA_SASL_USERNAME');
    return new KafkaJS.Kafka({
      kafkaJS: {
        clientId: 'nimbus-api',
        brokers: this.config.getOrThrow<string>('KAFKA_BROKERS').split(',').map((s) => s.trim()),
        ssl: (this.config.get<string>('KAFKA_SSL') ?? (user ? 'true' : 'false')) === 'true',
        ...(user && {
          sasl: {
            mechanism: (this.config.get<string>('KAFKA_SASL_MECHANISM') ?? 'plain').toLowerCase() as 'plain',
            username: user,
            password: this.config.getOrThrow<string>('KAFKA_SASL_PASSWORD'),
          },
        }),
      },
    });
  }

  async start(handle: (key: string) => Promise<void>) {
    const kafka = this.client();
    await this.ensureTopic(kafka);
    this.producer = kafka.producer({ kafkaJS: { idempotent: true, acks: -1 } });
    await this.producer.connect();
    this.consumer = kafka.consumer({ kafkaJS: { groupId: this.config.get<string>('KAFKA_GROUP_ID') ?? 'nimbus-mail', fromBeginning: false } });
    await this.consumer.connect();
    await this.consumer.subscribe({ topics: [this.topic] });
    await this.consumer.run({
      eachMessage: async ({ message }) => {
        const key = message.value?.toString();
        if (key) await handle(key);
      },
    });
    this.running = true;
    this.log.log(`Kafka mail relay on topic ${this.topic}`);
  }

  /** Confluent Cloud doesn't auto-create topics: create the mail topic on first start (no-op if it exists). */
  private async ensureTopic(kafka: KafkaJS.Kafka) {
    const admin = kafka.admin();
    await admin.connect();
    try {
      const existing = await admin.listTopics();
      if (!existing.includes(this.topic)) {
        await admin.createTopics({ topics: [{ topic: this.topic, numPartitions: 3 }] });
        this.log.log(`created Kafka topic ${this.topic}`);
      }
    } finally {
      await admin.disconnect().catch(() => {});
    }
  }

  async publish(key: string) {
    if (!this.producer) throw new Error('Kafka producer not started');
    await this.producer.send({ topic: this.topic, messages: [{ key, value: key }] });
  }

  async stop() {
    this.running = false;
    await this.consumer?.disconnect().catch(() => {});
    await this.producer?.disconnect().catch(() => {});
  }
}
