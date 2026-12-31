import type { KafkaJS } from '@confluentinc/kafka-javascript';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ensureTopic, kafkaClient, kafkaEnabled } from '../kafka/kafka.client';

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
    return kafkaEnabled(this.config);
  }

  private get topic() {
    return this.config.get<string>('KAFKA_MAIL_TOPIC') ?? 'nimbus.mail';
  }

  async start(handle: (key: string) => Promise<void>) {
    const kafka = kafkaClient(this.config);
    if (await ensureTopic(kafka, this.topic, 3, this.config)) this.log.log(`created Kafka topic ${this.topic}`);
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
