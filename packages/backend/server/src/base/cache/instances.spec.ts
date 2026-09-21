import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { PrismaClient } from '@prisma/client';
import test from 'ava';

import { createModule } from '../../__tests__/create-module';
import { ConfigModule } from '../config';
import { type CacheBackend } from './config';
import { Cache, SessionCache } from './instances';
import { CacheMaintenanceJob } from './job';
import { PostgresCacheProvider } from './postgres-provider';
import { RedisCacheProvider } from './provider';

const backendModule = (provider: CacheBackend) =>
  createModule({
    imports: [ConfigModule.override({ cache: { provider } })],
  });

const defaultModule = await createModule();
const redisModule = await backendModule('redis');
const postgresModule = await backendModule('postgres');

test.after.always(async () => {
  await Promise.all([
    defaultModule.close(),
    redisModule.close(),
    postgresModule.close(),
  ]);
});

test('should use Redis by default', t => {
  t.true(defaultModule.get(Cache) instanceof RedisCacheProvider);
  t.true(defaultModule.get(SessionCache) instanceof RedisCacheProvider);
});

test('should use Redis when explicitly configured', t => {
  t.true(redisModule.get(Cache) instanceof RedisCacheProvider);
  t.true(redisModule.get(SessionCache) instanceof RedisCacheProvider);
});

test('should use PostgreSQL when explicitly configured', t => {
  t.true(postgresModule.get(Cache) instanceof PostgresCacheProvider);
  t.true(postgresModule.get(SessionCache) instanceof PostgresCacheProvider);
});

test('should keep the two cache namespaces apart', t => {
  const cache = postgresModule.get(Cache) as PostgresCacheProvider;
  const session = postgresModule.get(SessionCache) as PostgresCacheProvider;

  t.is(cache.namespace, 'cache');
  t.is(session.namespace, 'session');
});

test('should purge expired entries on the maintenance schedule', async t => {
  const cache = postgresModule.get(Cache);
  const db = postgresModule.get(PrismaClient);
  const key = `purge:${randomUUID()}`;
  const where = { namespace: 'cache', key };

  t.true(await cache.set(key, 1, { ttl: 200 }));
  await delay(400);

  // PostgreSQL does not evict anything by itself: the row is only invisible
  // to readers until the job sweeps it.
  t.is(await db.cacheEntry.count({ where }), 1);
  t.is(await cache.get(key), undefined);

  await postgresModule.get(CacheMaintenanceJob).purgeExpiredEntries();

  t.is(await db.cacheEntry.count({ where }), 0);
});

test('should leave the maintenance job idle on the Redis backend', async t => {
  await t.notThrowsAsync(() =>
    redisModule.get(CacheMaintenanceJob).purgeExpiredEntries()
  );
});
