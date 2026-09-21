import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';

import { metrics } from '../metrics';
import { Cache, SessionCache } from './instances';
import { PostgresCacheProvider } from './postgres-provider';

const PURGE_BATCH_SIZE = 1000;
const PURGE_MAX_BATCHES = 100;

/**
 * Redis evicts expired keys on its own, PostgreSQL does not. Without this job
 * the `cache_entries` table only ever grows.
 */
@Injectable()
export class CacheMaintenanceJob {
  private readonly logger = new Logger(CacheMaintenanceJob.name);

  constructor(
    private readonly cache: Cache,
    private readonly sessionCache: SessionCache
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES, { waitForCompletion: true })
  async purgeExpiredEntries() {
    const namespaces = [this.cache, this.sessionCache].filter(
      (provider): provider is PostgresCacheProvider =>
        provider instanceof PostgresCacheProvider
    );

    // `purgeExpired` sweeps the whole table, so one namespace is enough to
    // drive it; the rest only contribute their size to the metrics below.
    const [sweeper] = namespaces;
    if (!sweeper) {
      return;
    }

    let purged = 0;
    for (let batch = 0; batch < PURGE_MAX_BATCHES; batch++) {
      const count = await sweeper.purgeExpired(PURGE_BATCH_SIZE);
      purged += count;
      if (count < PURGE_BATCH_SIZE) break;
    }

    if (purged > 0) {
      this.logger.debug(`Purged ${purged} expired cache entries`);
    }

    for (const provider of namespaces) {
      const stats = await provider.stats();
      const attributes = { namespace: provider.namespace };
      metrics.cache.gauge('entries').record(stats.entries, attributes);
      metrics.cache.gauge('entry_bytes').record(stats.bytes, attributes);
      metrics.cache.gauge('expired_entries').record(stats.expired, attributes);
    }
  }
}
