// Check the Confluent Kafka connection with the KAFKA_* values in .env: connect, ensure the mail topic, produce + consume one message.
// usage: node --env-file=.env scripts/kafka-test.mjs
import { KafkaJS } from '@confluentinc/kafka-javascript';

const brokers = (process.env.KAFKA_BROKERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
if (!brokers.length) throw new Error('KAFKA_BROKERS is empty — add the bootstrap server from Confluent Cloud → Cluster settings → Endpoints');
const topic = process.env.KAFKA_MAIL_TOPIC ?? 'nimbus.mail';
const kafka = new KafkaJS.Kafka({
  kafkaJS: {
    clientId: 'nimbus-kafka-test',
    brokers,
    ssl: true,
    sasl: { mechanism: 'plain', username: process.env.KAFKA_SASL_USERNAME, password: process.env.KAFKA_SASL_PASSWORD },
  },
});

const admin = kafka.admin();
await admin.connect();
const topics = await admin.listTopics();
console.log(`connected to ${brokers[0]} · ${topics.length} topic(s)`);
if (!topics.includes(topic)) {
  await admin.createTopics({ topics: [{ topic, numPartitions: 3 }] });
  console.log(`created topic ${topic}`);
}
await admin.disconnect();

const marker = `kafka-test-${Date.now()}`;
const consumer = kafka.consumer({ kafkaJS: { groupId: `nimbus-kafka-test-${Date.now()}`, fromBeginning: false } });
await consumer.connect();
await consumer.subscribe({ topics: [topic] });
const got = new Promise((resolve) => consumer.run({ eachMessage: async ({ message }) => message.value?.toString() === marker && resolve(true) }));
await new Promise((r) => setTimeout(r, 4000)); // let the consumer join

const producer = kafka.producer();
await producer.connect();
await producer.send({ topic, messages: [{ key: marker, value: marker }] });
console.log('produced test message');
const ok = await Promise.race([got, new Promise((r) => setTimeout(() => r(false), 30000))]);
console.log(ok ? 'consumed it back — Kafka works end to end ✓' : 'did not receive the message within 30s');
await producer.disconnect();
await consumer.disconnect();
process.exit(ok ? 0 : 1);
