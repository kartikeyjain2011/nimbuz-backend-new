// Check the real Confluent cluster in .env: SASL_SSL, topics nimbus.mail and nimbus.play, one produce and one consume.
// usage: node --env-file=.env scripts/kafka-test.mjs
// Prints topic names and partition counts. Does not print the bootstrap server, the API key, or the API secret.
import kafkaPkg from '@confluentinc/kafka-javascript';

const { AdminClient, KafkaJS } = kafkaPkg;

const brokers = (process.env.KAFKA_BROKERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const user = process.env.KAFKA_SASL_USERNAME ?? '';
const password = process.env.KAFKA_SASL_PASSWORD ?? '';
if (!brokers.length || !user || !password) {
  console.error('Missing Confluent settings. Put these in .env: KAFKA_BROKERS (bootstrap server), KAFKA_SASL_USERNAME (API key), KAFKA_SASL_PASSWORD (API secret).');
  process.exit(1);
}

const mailTopic = process.env.KAFKA_MAIL_TOPIC ?? 'nimbus.mail';
const playTopic = process.env.KAFKA_PLAY_TOPIC ?? 'nimbus.play';
const want = [[mailTopic, 3], [playTopic, 6]];
const safe = (e) => String(e?.message ?? e).replace(/[a-z0-9.-]+\.(confluent\.cloud|aws\.confluent\.cloud)(?::\d+)?/gi, '<broker>');

const kafka = new KafkaJS.Kafka({
  kafkaJS: {
    clientId: 'nimbus-kafka-test',
    brokers,
    ssl: true,
    sasl: { mechanism: 'plain', username: user, password },
    logLevel: KafkaJS.logLevel.ERROR,
  },
});

const admin = kafka.admin();
await admin.connect();
console.log('Confluent answered (SASL_SSL)');
const names = new Set(await admin.listTopics());
for (const [topic, partitions] of want) {
  if (!names.has(topic)) {
    await admin.createTopics({ topics: [{ topic, numPartitions: partitions }] });
    names.add(topic);
    console.log(`created ${topic}`);
  }
}
for (const [topic, partitions] of want) {
  const [meta] = await admin.fetchTopicMetadata({ topics: [topic] });
  const have = meta?.partitions?.length ?? 0;
  if (have < partitions) {
    await grow(topic, partitions);
    const [again] = await admin.fetchTopicMetadata({ topics: [topic] });
    console.log(`${topic} partitions=${again?.partitions?.length ?? 0}`);
  } else {
    console.log(`${topic} partitions=${have}`);
  }
}
await admin.disconnect();

for (const [topic] of want) {
  const marker = `kafka-test-${topic}-${Date.now()}`;
  const consumer = kafka.consumer({ kafkaJS: { groupId: `nimbus-kafka-test-${topic}-${Date.now()}`, fromBeginning: false } });
  await consumer.connect();
  await consumer.subscribe({ topics: [topic] });
  const got = new Promise((resolve) => consumer.run({ eachMessage: async ({ message }) => message.value?.toString() === marker && resolve(true) }));
  await new Promise((r) => setTimeout(r, 2500));
  const producer = kafka.producer();
  await producer.connect();
  await producer.send({ topic, messages: [{ key: 'kafka-test', value: marker }] });
  const ok = await Promise.race([got, new Promise((r) => setTimeout(() => r(false), 20000))]);
  await producer.disconnect();
  await consumer.disconnect();
  if (!ok) {
    console.error(`did not consume the marker on ${topic}`);
    process.exit(1);
  }
  console.log(`produced and consumed one marker on ${topic}`);
}
console.log('round trip ok');
process.exit(0);

function grow(topic, partitions) {
  const raw = AdminClient.create({
    'bootstrap.servers': brokers.join(','),
    'security.protocol': 'SASL_SSL',
    'sasl.mechanisms': 'PLAIN',
    'sasl.username': user,
    'sasl.password': password,
  });
  return new Promise((resolve, reject) => {
    raw.createPartitions(topic, partitions, 10000, (err) => {
      raw.disconnect();
      if (err) reject(new Error(safe(err)));
      else resolve();
    });
  });
}
