import { z } from 'zod';

import { defineModuleConfig } from '../config';

export type CacheBackend = 'redis' | 'postgres';

declare global {
  interface AppConfigSchema {
    cache: {
      provider: CacheBackend;
    };
  }
}

defineModuleConfig('cache', {
  provider: {
    desc: 'Where application and session cache entries are stored. `postgres` keeps them in the `cache_entries` table so no Redis server is required.',
    default: 'redis',
    env: ['CACHE_BACKEND', 'string'],
    shape: z.enum(['redis', 'postgres']),
  },
});
