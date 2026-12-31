import { type CanActivate, Controller, Get, HttpException, Module, Param, Post, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaModule, PrismaService } from '../prisma/prisma.service';
import { MetricsModule, MetricsService } from './metrics.service';
import { PlaySessionMetrics } from './play-session.metrics';

// spec files are not compiled with decorators, so they are put on by hand
class Never implements CanActivate {
  canActivate(): boolean {
    throw new UnauthorizedException();
  }
}
class Things {
  one(id: string) {
    if (id === 'broken') throw new Error('on purpose');
    if (id === 'busy') throw new HttpException('later', 503);
    return { id };
  }
  make() {
    return {};
  }
  secret() {
    return {};
  }
}
class Infra {
  launch() {
    return {};
  }
}
const on = (type: { prototype: object }, name: string, ...how: MethodDecorator[]) => how.forEach((h) => h(type.prototype, name, Object.getOwnPropertyDescriptor(type.prototype, name)!));
Controller('things')(Things);
on(Things, 'one', Get(':id'));
Param('id')(Things.prototype, 'one', 0);
on(Things, 'make', Post());
on(Things, 'secret', UseGuards(new Never()), Get(':id/secret'));
Controller('infra')(Infra);
on(Infra, 'launch', Post('rigs/launch'));
class App {}
Module({ imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), PrismaModule, MetricsModule], controllers: [Things, Infra] })(App);

describe('the numbers of the API', () => {
  const TOKEN = 't'.repeat(64);
  let app: NestExpressApplication, metrics: MetricsService;
  const was = { ...process.env };

  beforeAll(async () => {
    Object.assign(process.env, { METRICS_TOKEN: TOKEN, NODE_ENV: 'production' });
    const made = await Test.createTestingModule({ imports: [App] }).overrideProvider(PrismaService).useValue({}).overrideProvider(PlaySessionMetrics).useValue({ refresh: async () => {} }).compile();
    app = made.createNestApplication<NestExpressApplication>({ logger: false });
    app.setGlobalPrefix('v1', { exclude: ['metrics'] });
    metrics = app.get(MetricsService);
    await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => {
    await app?.close();
    process.env = was;
  });

  it('counts every answer with its real status, by route and never by address', async () => {
    const http = request(app.getHttpServer());
    for (const path of ['1', '2', 'broken', 'busy', '3/secret']) await http.get(`/v1/things/${path}`);
    await http.post('/v1/things');
    await http.post('/v1/infra/rigs/launch');
    await http.get('/v1/wp-login.php');
    await new Promise((r) => setTimeout(r, 50));
    const seen = (await metrics.httpRequests.get()).values.map((v) => `${v.labels.method} ${v.labels.route} ${v.labels.status} ${v.value}`).sort();
    expect(seen).toEqual(['GET /v1/things/:id 200 2', 'GET /v1/things/:id 500 1', 'GET /v1/things/:id 503 1', 'GET /v1/things/:id/secret 401 1', 'GET unmatched 404 1', 'POST /v1/infra/rigs/launch 201 1', 'POST /v1/things 201 1']);
    // what players wait for: without the PCs' own questions and without addresses that don't exist
    expect((await metrics.httpPlayer.get()).values.find((v) => v.metricName?.endsWith('_count'))?.value).toBe(6);
  });

  it('is closed without the token', async () => {
    const http = request(app.getHttpServer());
    await http.get('/metrics').expect(401);
    await http.get('/metrics').set('authorization', `Bearer ${TOKEN.slice(1)}x`).expect(401);
    await http.get('/metrics').set('authorization', `Bearer ${TOKEN}`).expect(200).expect(/nimbus_http_requests_total\{/);
    process.env.METRICS_TOKEN = '';
    await http.get('/metrics').expect(404);
    process.env.METRICS_TOKEN = TOKEN;
  });
});
