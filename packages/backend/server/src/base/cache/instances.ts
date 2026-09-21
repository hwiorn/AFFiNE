import { Provider } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaClient } from '@prisma/client';

import { Config } from '../config';
import { CacheRedis, SessionRedis } from '../redis';
import { PostgresCacheProvider } from './postgres-provider';
import { CacheProvider, RedisCacheProvider } from './provider';

/**
 * Injection token for the application wide cache. It carries no implementation
 * of its own: the backend is chosen from `cache.provider` while the module is
 * built, so a PostgreSQL deployment never constructs a Redis client.
 */
export abstract class Cache extends CacheProvider {}

/** Injection token for the session scoped cache. */
export abstract class SessionCache extends CacheProvider {}

type RedisToken = typeof CacheRedis | typeof SessionRedis;

function selectBackend(namespace: string, redis: RedisToken) {
  return (config: Config, ref: ModuleRef, db: PrismaClient): CacheProvider =>
    config.cache.provider === 'postgres'
      ? new PostgresCacheProvider(db, namespace)
      : // resolved here rather than injected, so the Redis client is only
        // touched when it is actually the selected backend
        new RedisCacheProvider(ref.get(redis, { strict: false }));
}

export const CacheProviders: Provider[] = [
  {
    provide: Cache,
    useFactory: selectBackend('cache', CacheRedis),
    inject: [Config, ModuleRef, PrismaClient],
  },
  {
    provide: SessionCache,
    useFactory: selectBackend('session', SessionRedis),
    inject: [Config, ModuleRef, PrismaClient],
  },
];
