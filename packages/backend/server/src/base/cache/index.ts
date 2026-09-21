import './config';

import { Global, Module } from '@nestjs/common';

import { Cache, CacheProviders, SessionCache } from './instances';
import { CacheInterceptor } from './interceptor';
import { CacheMaintenanceJob } from './job';

@Global()
@Module({
  providers: [...CacheProviders, CacheMaintenanceJob, CacheInterceptor],
  exports: [Cache, SessionCache, CacheInterceptor],
})
export class CacheModule {}
export { Cache, SessionCache };
export { type CacheBackend } from './config';
export { CacheInterceptor, MakeCache, PreventCache } from './interceptor';
export { CacheMaintenanceJob } from './job';
export { PostgresCacheProvider } from './postgres-provider';
export { isValidCacheTtl, RedisCacheProvider } from './provider';
