import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Lines, mark } from './lines.mjs';
import { metrics, serve } from './server.mjs';

const r = (goodputKbps, lossPercent, targetFps = 60) => ({ goodputKbps, lossPercent, targetFps, height: 1080 });

test('two streams on a full 38 Mbps line get shares that fit', () => {
  const l = new Lines('salt'), wants = { a: 53_000, b: 35_000 }, cap = { a: Infinity, b: Infinity }, loss = [];
  for (let t = 0; t < 180_000; t += 2000) {
    const sent = { a: Math.min(wants.a, cap.a), b: Math.min(wants.b, cap.b) }, kept = Math.min(1, 38_500 / (sent.a + sent.b));
    for (const id of ['a', 'b']) cap[id] = l.report('1.1.1.1', id, r(sent[id] * kept, (1 - kept) * 100, id === 'b' ? 120 : 60), t)?.capKbps ?? cap[id];
    if (t > 10_000) loss.push((1 - kept) * 100);
  }
  assert.ok(Math.max(...loss) < 8);
  assert.ok(cap.a + cap.b <= 38_500 && cap.a > 12_000);
  assert.ok(l.cuts > 0);
});

test('a line that was full before gives the next stream a start that fits; an unknown or quiet one the usual start', () => {
  const l = new Lines('salt');
  assert.equal(l.start('x', 25_000, 0), 15_000);
  for (let t = 0; t < 20_000; t += 2000) l.report('slow', 's', r(8_000, 12), t);
  assert.equal(l.start('slow', 25_000, 60_000), 5_600);
  for (let t = 0; t < 20_000; t += 2000) l.report('quiet', 's', r(2_000, 0), t);
  assert.equal(l.start('quiet', 25_000, 60_000), 15_000);
  for (let t = 0; t < 20_000; t += 2000) l.report('fast', 's', r(60_000, 0), t);
  assert.equal(l.start('fast', 25_000, 60_000), 25_000);
  assert.equal(l.start('slow', 25_000, 25 * 3600e3), 15_000);
});

test('keeps no address, only a mark', () => {
  assert.equal(mark('49.36.1.2', 's'), mark('49.36.1.2', 's'));
  assert.notEqual(mark('49.36.1.2', 's'), mark('49.36.1.2', 'other'));
  assert.ok(!mark('49.36.1.2', 's').includes('49'));
});

test('answers only signed, sensible reports, and only while leading', async () => {
  const state = { lines: null }, server = serve({ secret: 'k'.repeat(32), state });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, key = 'k'.repeat(32)) => { const text = JSON.stringify(body); const res = await fetch(url + path, { method: 'POST', body: text, headers: { 'x-nimbus-signature': 'sha256=' + createHmac('sha256', key).update(text).digest('hex') } }); return [res.status, await res.json()]; };
  const good = { network: '1.1.1.1', stream: 's', ...r(9_000, 0) };
  assert.equal((await fetch(url + '/readyz')).status, 503);
  assert.equal((await post('/v1/report', good))[0], 503);
  state.lines = new Lines('x');
  assert.equal((await fetch(url + '/readyz')).status, 200);
  assert.deepEqual(await post('/v1/report', good), [200, { share: null }]);
  assert.deepEqual(await post('/v1/start', { network: 'n', ceilingKbps: 25_000 }), [200, { startKbps: 15_000 }]);
  assert.equal((await post('/v1/report', good, 'wrong'))[0], 401);
  for (const bad of [{ ...good, lossPercent: 101 }, { ...good, goodputKbps: 'x' }, { ...good, network: '' }, null]) assert.equal((await post('/v1/report', bad))[0], 400);
  assert.match(await (await fetch(url + '/metrics')).text(), /nimbuz_abr_streams 1\n/);
  server.close();
});

test('5,000 streams reporting every 2 s cost one processor little', () => {
  const l = new Lines('salt'), from = performance.now(); let n = 0;
  for (let t = 0; t < 10_000; t += 2000) for (let i = 0; i < 5000; i++, n++) l.report(`10.${i >> 9}.${(i >> 1) & 255}.1`, `s${i}`, r(12_000, i % 50 ? 0 : 5), t);
  const perSecond = (n / (performance.now() - from)) * 1000;
  console.log(`# ${Math.round(perSecond)} reports a second`);
  assert.ok(perSecond > 5_000);
  assert.match(metrics(l.numbers(8_000), true), /nimbuz_abr_streams 5000/);
});

test('the shared parts are the ones the backend and the manager use', () => {
  const same = (a, b) => assert.equal(readFileSync(new URL(a, import.meta.url), 'utf8'), readFileSync(new URL(b, import.meta.url), 'utf8'), a);
  same('link-groups.ts', '../src/sessions/link-groups.ts');
  same('kube.mjs', '../stream-manager/kube.mjs');
  same('leader.mjs', '../stream-manager/leader.mjs');
});
