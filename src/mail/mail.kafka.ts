import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { KafkaLink } from '../kafka/kafka-link.service';

/**
 * Kafka relay for the mail outbox (optional: on when KAFKA_BROKERS is set). Only the key of a mail travels, and it is made of
 * ids (receipt:pay_…, waitlist-approved:…). Whoever reads it looks the mail up in Postgres and delivers it, so no address, name
 * or text ever leaves our own database this way.
 */
@Injectable()
export class MailKafka {
  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly link?: KafkaLink,
  ) {}

  get enabled() {
    return !!this.link?.enabled;
  }

  /** The way is open right now. */
  get running() {
    return !!this.link?.open(this.topic);
  }

  private get topic() {
    return this.config.get<string>('KAFKA_MAIL_TOPIC') ?? 'nimbus.mail';
  }

  /** Once, before the API has started. */
  read(handle: (key: string) => Promise<void>) {
    this.link?.read(this.topic, 3, (m) => handle(m.value));
  }

  async publish(key: string) {
    // a key with anything else in it is not one of ours: that mail goes out without Kafka
    if (!/^[\w:.-]+$/.test(key)) throw new Error('the key is not made of ids only');
    await this.link!.send(this.topic, [{ key, value: key }]);
  }
}
