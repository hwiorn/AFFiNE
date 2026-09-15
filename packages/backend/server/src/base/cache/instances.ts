import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

import { CacheRedis, SessionRedis } from '../redis';
import { CacheProvider } from './provider';
import { PostgresCacheProvider } from './postgres-provider';

@Injectable()
export class Cache extends CacheProvider {
  constructor(redis: CacheRedis, db: PrismaClient) {
    super(redis);
    if (cacheBackend() === 'postgres') {
      return new PostgresCacheProvider(db, 'cache') as unknown as Cache;
    }
  }
}

@Injectable()
export class SessionCache extends CacheProvider {
  constructor(redis: SessionRedis, db: PrismaClient) {
    super(redis);
    if (cacheBackend() === 'postgres') {
      return new PostgresCacheProvider(
        db,
        'session'
      ) as unknown as SessionCache;
    }
  }
}

/** Defaults to Redis for backwards compatibility; set CACHE_BACKEND=postgres
 * to use PostgreSQL-backed application/session caching. */
export function cacheBackend(): 'redis' | 'postgres' {
  return process.env.CACHE_BACKEND?.trim().toLowerCase() === 'postgres'
    ? 'postgres'
    : 'redis';
}
