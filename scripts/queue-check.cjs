// End-to-end check of "one player per game" against a real database, using the built queue and session services.
// Makes its own temporary regions, machines, games and players, and removes them afterwards. No VMs, payments or emails.
// usage: npm run build; node --env-file=.env scripts/queue-check.cjs
delete process.env.ONE_PLAYER_PER_GAME;
const { PrismaService } = require('../dist/prisma/prisma.service');
const { QueueService } = require('../dist/sessions/queue.service');
const { SessionsService } = require('../dist/sessions/sessions.service');
const { RigsService } = require('../dist/infra/rigs.service');
const { TrialService } = require('../dist/subscriptions/trial.service');

const tag = `qcheck-${Date.now()}`;
const [here, there] = [`${tag}-r1`, `${tag}-r2`];
const [game, other] = [`${tag}-g1`, `${tag}-g2`];
const who = (n) => `${tag}-${n}`;
const plans = { [who('std')]: 'standard', [who('std2')]: 'standard', [who('std3')]: 'standard', [who('perf')]: 'performance' };
const users = [...Object.keys(plans), who('trial')];
let failed = 0;
const check = (name, ok, seen) => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${JSON.stringify(seen)}`}`);
};

(async () => {
  const prisma = new PrismaService();
  await prisma.$connect();
  // endDue() looks at every session, and an open turn counts for every region
  const open = (await prisma.playSession.count({ where: { status: { in: ['starting', 'running'] } } })) + (await prisma.queueEntry.count({ where: { status: { in: ['waiting', 'ready'] } } }));
  if (open) {
    console.log(`REFUSED: ${open} real player(s) in this database, not running the check`);
    process.exit(2);
  }
  const nothing = async () => {};
  const events = { add: nothing, record: nothing, recordAtMost: nothing, kick() {} };
  const metric = { observe() {}, inc() {}, set() {}, reset() {} };
  const metrics = { queueWait: metric, rigStart: metric, sessionsEnded: metric };
  const usage = { usage: async (u) => ({ plan: plans[u] ?? null, remainingSeconds: 3600 }), refuseWithoutHours() {}, notify() {} };
  const subs = { plan: async (u) => plans[u] ?? null };
  const stores = { require: async () => ({}) };
  const trial = Object.create(TrialService.prototype);
  trial.usablePass = async () => ({ id: `${tag}-pass` });
  const tokens = { signalingUrl: () => '', directUrl: () => null, issue: () => 'ticket' };
  const rigs = new RigsService(prisma, { enabled: false }, tokens, { get: () => undefined });
  const games = { known: (slug) => prisma.game.findUniqueOrThrow({ where: { slug } }), assertPlayable: nothing };
  // two of them, as with two API processes
  const make = () => new QueueService(prisma, games, subs, { ensure: nothing }, usage, trial, rigs, events, metrics, {}, stores);
  const queue = make();
  const queue2 = make();
  const sessions = new SessionsService(prisma, queue, rigs, tokens, subs, usage, trial, events, metrics, { pick: async () => null, view: async () => null }, stores);

  const joined = {};
  const join = async (n, g = game, region = here, q = queue) => (joined[n] = await q.join(who(n), g, region, { trial: n === 'trial' }));
  const now = (n) => queue.status(who(n), joined[n].id);
  const start = (n) => sessions.start(who(n), joined[n].id, {});
  const end = (n, s) => sessions.end(who(n), s.id);
  const tick = () => queue.promoteDue();

  try {
    for (const id of [here, there]) {
      await prisma.region.create({ data: { id, name: id, country: 'Test', capacity: 10 } });
      await prisma.rig.createMany({ data: [1, 2, 3, 4].map((i) => ({ name: `${id}-${i}`, regionId: id, tier: 'performance', provider: 'simulated', status: 'free' })) });
    }
    await prisma.game.createMany({ data: [game, other].map((slug) => ({ slug, title: slug })) });
    await prisma.user.createMany({ data: users.map((id) => ({ id })) });
    await prisma.trialPass.create({ data: { id: `${tag}-pass`, userId: who('trial'), orderId: `${tag}-order`, paymentId: 'none', amount: 0, expiresAt: new Date(Date.now() + 86_400_000) } });

    const a = await join('std');
    check('first Standard player gets in straight away', a.status === 'ready' && !a.instant, a);
    const beforeStart = await join('std3');
    check('the next one waits even before the first has pressed start', beforeStart.status === 'waiting' && beforeStart.waitReason === 'game_busy', beforeStart);
    await queue.leave(who('std3'), beforeStart.id);
    const sA = await start('std');

    const t = await join('trial');
    check('trial player waits while the game is being played, with machines free', t.status === 'waiting' && t.waitReason === 'game_busy' && t.position === 1 && t.etaMinutes > 0, t);
    const b = await join('std2', game, there);
    check('so does a Standard player in another region', b.status === 'waiting' && b.waitReason === 'game_busy', b);
    const o = await join('std3', other);
    check('someone behind them gets into another game', o.status === 'ready', o);
    await queue.leave(who('std3'), o.id);

    const p = await join('perf');
    check('Performance gets in although the game is being played', p.status === 'ready' && p.instant, p);
    const sP = await start('perf');

    await end('std', sA);
    await tick();
    check('Performance is still in the game: the others keep waiting', (await now('trial')).status === 'waiting' && (await now('std2')).status === 'waiting');
    await queue.leave(who('trial'), t.id);
    await end('perf', sP);
    await tick();
    check('game closed: the player waiting in the other region is let in', (await now('std2')).status === 'ready', await now('std2'));

    const t2 = await join('trial');
    const c = await join('std3');
    check('Standard is in front of the trial player', t2.position === 1 && c.position === 1 && (await now('trial')).position === 2, [t2.position, c.position]);
    const sB = await start('std2');
    await end('std2', sB);
    await tick();
    check('next turn: Standard before trial', (await now('std3')).status === 'ready' && (await now('trial')).status === 'waiting', [(await now('std3')).status, (await now('trial')).status]);

    const sC = await start('std3');
    await prisma.playSession.update({ where: { id: sC.id }, data: { startedAt: new Date(Date.now() - 900_000), rigReadyAt: new Date(Date.now() - 900_000), connectedAt: new Date(Date.now() - 800_000), lastSeenAt: new Date(Date.now() - 700_000) } });
    await sessions.endDue();
    await tick();
    const gone = await prisma.playSession.findUniqueOrThrow({ where: { id: sC.id } });
    check('closed tab: the session ends by itself and the trial player is let in', gone.status === 'ended' && gone.endReason === 'disconnected' && (await now('trial')).status === 'ready', [gone.status, gone.endReason, (await now('trial')).status]);

    const d = await join('std');
    check('waits for the trial player', d.status === 'waiting', d);
    await prisma.queueEntry.update({ where: { id: joined.trial.id }, data: { readyExpiresAt: new Date(Date.now() - 1000) } });
    await tick();
    await tick();
    check('a turn nobody takes goes to the next player', (await now('trial')).status === 'expired' && (await now('std')).status === 'ready', [(await now('trial')).status, (await now('std')).status]);
    await queue.leave(who('std'), d.id);

    let doubles = 0;
    for (let i = 0; i < 5; i++) {
      await Promise.all([join('std', game, here), join('std2', game, there, queue2)]);
      const both = [(await now('std')).status, (await now('std2')).status].sort().join();
      if (both !== 'ready,waiting') doubles++;
      await prisma.queueEntry.updateMany({ where: { gameSlug: game, status: { in: ['waiting', 'ready'] } }, data: { status: 'cancelled', endedAt: new Date() } });
      await prisma.rig.updateMany({ where: { regionId: { in: [here, there] } }, data: { status: 'free', queueEntryId: null } });
    }
    check('two regions at the same moment, five times: only one player gets in', doubles === 0, doubles);
  } catch (e) {
    failed++;
    console.log('ERROR', e.stack ?? e.message);
  } finally {
    await new Promise((r) => setTimeout(r, 2000)); // promotions that were started on the side
    queue.onModuleDestroy();
    queue2.onModuleDestroy();
    const regionId = { in: [here, there] };
    await prisma.rig.deleteMany({ where: { regionId } });
    await prisma.$executeRaw`DELETE FROM "RigShift" WHERE "regionId" IN (${here}, ${there})`; // written by a trigger; the traffic report counts them
    await prisma.playSession.deleteMany({ where: { regionId } });
    await prisma.queueEntry.deleteMany({ where: { regionId } });
    await prisma.trialPass.deleteMany({ where: { userId: { in: users } } });
    await prisma.libraryItem.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.game.deleteMany({ where: { slug: { in: [game, other] } } });
    await prisma.region.deleteMany({ where: { id: regionId } });
    console.log(`cleaned up · ${failed} failed`);
    await prisma.$disconnect();
    process.exit(failed ? 1 : 0);
  }
})();
