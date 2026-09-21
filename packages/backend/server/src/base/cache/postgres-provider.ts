import { AsyncLocalStorage } from 'node:async_hooks';

import { Prisma, PrismaClient } from '@prisma/client';

import {
  CacheProvider,
  type CacheSetOptions,
  isValidCacheTtl,
  type ThrottleOptions,
  type ThrottleResult,
} from './provider';

type StoredValue =
  | { type: 'value'; value: unknown }
  | { type: 'list'; values: unknown[] }
  | { type: 'map'; values: Record<string, unknown> };

type CacheEntry = { value: string };
type ConsumedEntry = { value: string; live: boolean };
type ExpiringEntry = { value: string; expiresAt: Date | null };
type TtlEntry = { ttl: number | null };
type CacheStatsEntry = { entries: bigint; bytes: bigint; expired: bigint };

export type PostgresCacheStats = {
  entries: number;
  bytes: number;
  expired: number;
};

/** Redis reports a missing key as `-2` and a key without expiry as `-1`. */
const TTL_NO_KEY = -2;

/**
 * What should happen to the `expires_at` of a row that already exists. The
 * expiry is a correctness concern, not a detail: silently dropping it turns a
 * rate limit counter into a permanent lockout, so every write states which of
 * the Redis behaviours it stands in for.
 */
const EXPIRY_POLICIES = {
  /** `SET key value` drops whatever expiry the key had. */
  clear: Prisma.sql`NULL`,
  /** `SET key value PX ttl` installs a new expiry. */
  replace: Prisma.sql`EXCLUDED.expires_at`,
  /** `INCRBY`, `RPUSH` and `HSET` leave a live expiry untouched. */
  keep: Prisma.sql`CASE WHEN cache_entries.expires_at > clock_timestamp() THEN cache_entries.expires_at END`,
  /** `INCRBY` plus `PEXPIRE`, which only expires a counter that has no live expiry yet. */
  refresh: Prisma.sql`CASE WHEN cache_entries.expires_at > clock_timestamp() THEN cache_entries.expires_at ELSE EXCLUDED.expires_at END`,
} as const;

type ExpiryPolicy = keyof typeof EXPIRY_POLICIES;

/** Milliseconds left on a row, reported the way `PTTL` reports a missing expiry. */
function remainingMillis(expiresAt: Date | null, now: number): number {
  return expiresAt === null ? -1 : expiresAt.getTime() - now;
}

function parseStoredValue(raw: string): StoredValue | undefined {
  try {
    return JSON.parse(raw) as StoredValue;
  } catch {
    return undefined;
  }
}

/**
 * A small PostgreSQL-backed cache namespace. Read-modify-write operations take
 * a transaction advisory lock for their key, which gives Redis-like atomicity
 * even when the row does not exist yet. Operations that a single statement can
 * already perform atomically do not take the lock, so the connection pool is
 * not held hostage by plain `set`/`delete` traffic.
 */
export class PostgresCacheProvider extends CacheProvider {
  private readonly transaction =
    new AsyncLocalStorage<Prisma.TransactionClient>();

  constructor(
    private readonly db: PrismaClient,
    readonly namespace: string
  ) {
    super();
  }

  private client() {
    return this.transaction.getStore() ?? this.db;
  }

  private async locked<T>(
    key: string,
    operation: () => Promise<T>
  ): Promise<T> {
    return this.db.$transaction(async tx => {
      // The two argument form keeps the namespace and the key in separate
      // halves of the 64 bit lock space. Concatenating them into one hashed
      // string would both collide more often and reject keys, because
      // PostgreSQL text cannot carry the NUL byte a separator would need.
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${this.namespace}), hashtext(${key}))
      `;
      return this.transaction.run(tx, operation);
    });
  }

  private async entry(key: string): Promise<StoredValue | undefined> {
    const rows = await this.client().$queryRaw<CacheEntry[]>`
      SELECT value
      FROM cache_entries
      WHERE namespace = ${this.namespace}
        AND key = ${key}
        AND (expires_at IS NULL OR expires_at > clock_timestamp())
    `;
    return rows[0] ? parseStoredValue(rows[0].value) : undefined;
  }

  private async write(
    key: string,
    value: StoredValue,
    policy: ExpiryPolicy,
    ttl?: number
  ): Promise<void> {
    // Every caller that supplies a TTL validates it before reaching this
    // low-level write helper.
    const expiresAt = ttl === undefined ? null : new Date(Date.now() + ttl);
    await this.client().$executeRaw(Prisma.sql`
      INSERT INTO cache_entries (namespace, key, value, expires_at)
      VALUES (${this.namespace}, ${key}, ${JSON.stringify(value)}, ${expiresAt}::timestamptz)
      ON CONFLICT (namespace, key) DO UPDATE
      SET value = EXCLUDED.value, expires_at = ${EXPIRY_POLICIES[policy]}
    `);
  }

  private async remove(key: string): Promise<boolean> {
    const deleted = await this.client().$executeRaw`
      DELETE FROM cache_entries WHERE namespace = ${this.namespace} AND key = ${key}
    `;
    return deleted > 0;
  }

  async get<T = unknown>(key: string): Promise<T> {
    try {
      const entry = await this.entry(key);
      return (entry?.type === 'value' ? entry.value : undefined) as T;
    } catch {
      return undefined as T;
    }
  }

  async set<T = unknown>(
    key: string,
    value: T,
    opts: CacheSetOptions = {}
  ): Promise<boolean> {
    if (opts.ttl !== undefined && !isValidCacheTtl(opts.ttl)) return false;
    try {
      // A single upsert is already atomic, so no advisory lock is needed.
      await this.write(
        key,
        { type: 'value', value },
        opts.ttl === undefined ? 'clear' : 'replace',
        opts.ttl
      );
      return true;
    } catch {
      return false;
    }
  }

  async setnx<T = unknown>(
    key: string,
    value: T,
    opts: CacheSetOptions = {}
  ): Promise<boolean> {
    if (opts.ttl !== undefined && !isValidCacheTtl(opts.ttl)) return false;
    try {
      const expiresAt =
        opts.ttl === undefined ? null : new Date(Date.now() + opts.ttl);
      // Only an already expired row may be taken over, which makes this the
      // atomic equivalent of `SET ... NX` without an advisory lock.
      const written = await this.client().$executeRaw`
        INSERT INTO cache_entries (namespace, key, value, expires_at)
        VALUES (${this.namespace}, ${key}, ${JSON.stringify({ type: 'value', value })}, ${expiresAt}::timestamptz)
        ON CONFLICT (namespace, key) DO UPDATE
        SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
        WHERE cache_entries.expires_at <= clock_timestamp()
      `;
      return written > 0;
    } catch {
      return false;
    }
  }

  private async change(
    key: string,
    amount: number,
    ttl?: number
  ): Promise<number> {
    if (ttl !== undefined && !isValidCacheTtl(ttl)) return 0;
    try {
      return await this.locked(key, async () => {
        const current = await this.entry(key);
        const value =
          current?.type === 'value' && typeof current.value === 'number'
            ? current.value + amount
            : amount;
        await this.write(
          key,
          { type: 'value', value },
          ttl === undefined ? 'keep' : 'refresh',
          ttl
        );
        return value;
      });
    } catch {
      return 0;
    }
  }

  increase(key: string, count = 1) {
    return this.change(key, count);
  }
  decrease(key: string, count = 1) {
    return this.change(key, -count);
  }
  increaseWithTtl(key: string, ttl: number, count = 1) {
    return this.change(key, count, ttl);
  }

  async delete(key: string): Promise<boolean> {
    try {
      return await this.remove(key);
    } catch {
      return false;
    }
  }

  async getAndDelete<T = unknown>(key: string): Promise<T | undefined> {
    try {
      // `DELETE ... RETURNING` consumes the row in one atomic statement. An
      // already expired row is removed too, but never handed back.
      const rows = await this.client().$queryRaw<ConsumedEntry[]>`
        DELETE FROM cache_entries
        WHERE namespace = ${this.namespace} AND key = ${key}
        RETURNING value, (expires_at IS NULL OR expires_at > clock_timestamp()) AS live
      `;
      const row = rows[0];
      if (!row?.live) return undefined;
      const stored = parseStoredValue(row.value);
      return stored?.type === 'value' ? (stored.value as T) : undefined;
    } catch {
      return undefined;
    }
  }

  async has(key: string): Promise<boolean> {
    try {
      return (await this.entry(key)) !== undefined;
    } catch {
      return false;
    }
  }

  async ttl(key: string): Promise<number> {
    try {
      const rows = await this.client().$queryRaw<TtlEntry[]>`
        -- CacheProvider.ttl() historically delegates to Redis TTL, whose
        -- public unit is seconds and which reports a key without expiry as
        -- -1. Keep callers such as invite-link expiry calculations compatible
        -- with that contract.
        SELECT (CASE
                  WHEN expires_at IS NULL THEN -1
                  ELSE CEIL(EXTRACT(EPOCH FROM expires_at - clock_timestamp()))
                END)::int AS ttl
        FROM cache_entries
        WHERE namespace = ${this.namespace} AND key = ${key}
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
      `;
      const ttl = rows[0]?.ttl;
      return ttl === undefined || ttl === null ? TTL_NO_KEY : Number(ttl);
    } catch {
      return TTL_NO_KEY;
    }
  }

  async expire(key: string, ttl: number): Promise<boolean> {
    if (!isValidCacheTtl(ttl)) return false;
    try {
      const updated = await this.client().$executeRaw`
        UPDATE cache_entries SET expires_at = ${new Date(Date.now() + ttl)}
        WHERE namespace = ${this.namespace} AND key = ${key}
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
      `;
      return updated > 0;
    } catch {
      return false;
    }
  }

  async throttle(
    key: string,
    { ttl, limit, blockDuration }: ThrottleOptions
  ): Promise<ThrottleResult> {
    const block = Math.max(blockDuration, 1);
    // Deliberately not guarded by a `catch`: the contract asks for a rejection
    // so an unreachable database cannot read as "no hits yet".
    return this.locked(key, async () => {
      const now = Date.now();
      const rows = await this.client().$queryRaw<ExpiringEntry[]>`
        SELECT value, expires_at AS "expiresAt"
        FROM cache_entries
        WHERE namespace = ${this.namespace}
          AND key = ${key}
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
      `;
      const stored = rows[0] ? parseStoredValue(rows[0].value) : undefined;
      const state = stored?.type === 'map' ? stored.values : {};
      const blockedUntil =
        typeof state.blockedUntil === 'number' ? state.blockedUntil : 0;
      let expiresAt = rows[0]?.expiresAt ?? null;
      let hits = typeof state.hits === 'number' ? state.hits : 0;

      if (blockedUntil > now) {
        return {
          totalHits: hits,
          timeToExpire: remainingMillis(expiresAt, now),
          timeToBlockExpire: blockedUntil - now,
        };
      }

      // A block that has run out starts a fresh window instead of resuming the
      // count that triggered it.
      hits = (blockedUntil > 0 ? 0 : hits) + 1;
      if (hits === 1) {
        expiresAt = new Date(now + ttl);
      }

      const values: Record<string, unknown> = { hits };
      let timeToBlockExpire = 0;
      if (hits > limit) {
        values.blockedUntil = now + block;
        timeToBlockExpire = block;
        // Outliving the block would release the caller early.
        if (remainingMillis(expiresAt, now) < block) {
          expiresAt = new Date(now + block);
        }
      }

      await this.client().$executeRaw`
        INSERT INTO cache_entries (namespace, key, value, expires_at)
        VALUES (${this.namespace}, ${key}, ${JSON.stringify({ type: 'map', values })}, ${expiresAt}::timestamptz)
        ON CONFLICT (namespace, key) DO UPDATE
        SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
      `;

      return {
        totalHits: hits,
        timeToExpire: remainingMillis(expiresAt, now),
        timeToBlockExpire,
      };
    });
  }

  private async listValue(key: string): Promise<unknown[]> {
    const entry = await this.entry(key);
    return entry?.type === 'list' ? entry.values : [];
  }

  async pushBack<T = unknown>(key: string, ...values: T[]): Promise<number> {
    try {
      return await this.locked(key, async () => {
        const list = await this.listValue(key);
        list.push(...values);
        await this.write(key, { type: 'list', values: list }, 'keep');
        return list.length;
      });
    } catch {
      return 0;
    }
  }
  async pushFront<T = unknown>(key: string, ...values: T[]): Promise<number> {
    try {
      return await this.locked(key, async () => {
        const list = await this.listValue(key);
        list.unshift(...values);
        await this.write(key, { type: 'list', values: list }, 'keep');
        return list.length;
      });
    } catch {
      return 0;
    }
  }
  async len(key: string): Promise<number> {
    try {
      return (await this.listValue(key)).length;
    } catch {
      return 0;
    }
  }
  async list<T = unknown>(
    key: string,
    start: number,
    end: number
  ): Promise<T[]> {
    try {
      const values = await this.listValue(key);
      const first = start < 0 ? Math.max(values.length + start, 0) : start;
      const last = end < 0 ? values.length + end + 1 : end + 1;
      return values.slice(first, last) as T[];
    } catch {
      return [];
    }
  }
  private async pop<T>(
    key: string,
    count: number,
    fromStart: boolean
  ): Promise<T[]> {
    if (count <= 0) return [];
    try {
      return await this.locked(key, async () => {
        const list = await this.listValue(key);
        const values = fromStart
          ? list.splice(0, count)
          : list.splice(Math.max(list.length - count, 0), count).reverse();
        if (list.length)
          await this.write(key, { type: 'list', values: list }, 'keep');
        else await this.remove(key);
        return values as T[];
      });
    } catch {
      return [];
    }
  }
  popFront<T = unknown>(key: string, count = 1) {
    return this.pop<T>(key, count, true);
  }
  popBack<T = unknown>(key: string, count = 1) {
    return this.pop<T>(key, count, false);
  }

  private async mapValue(key: string): Promise<Record<string, unknown>> {
    const entry = await this.entry(key);
    return entry?.type === 'map' ? entry.values : {};
  }
  async mapSet<T = unknown>(
    map: string,
    key: string,
    value: T
  ): Promise<boolean> {
    try {
      return await this.locked(map, async () => {
        const values = await this.mapValue(map);
        const isNew = !(key in values);
        values[key] = value;
        await this.write(map, { type: 'map', values }, 'keep');
        return isNew;
      });
    } catch {
      return false;
    }
  }
  private async mapChange(
    map: string,
    key: string,
    amount: number
  ): Promise<number> {
    try {
      return await this.locked(map, async () => {
        const values = await this.mapValue(map);
        const value =
          typeof values[key] === 'number'
            ? (values[key] as number) + amount
            : amount;
        values[key] = value;
        await this.write(map, { type: 'map', values }, 'keep');
        return value;
      });
    } catch {
      return 0;
    }
  }
  mapIncrease(map: string, key: string, count = 1) {
    return this.mapChange(map, key, count);
  }
  mapDecrease(map: string, key: string, count = 1) {
    return this.mapChange(map, key, -count);
  }
  async mapGet<T = unknown>(map: string, key: string): Promise<T | undefined> {
    try {
      return (await this.mapValue(map))[key] as T | undefined;
    } catch {
      return undefined;
    }
  }
  async mapDelete(map: string, key: string): Promise<boolean> {
    try {
      return await this.locked(map, async () => {
        const values = await this.mapValue(map);
        if (!(key in values)) return false;
        delete values[key];
        if (Object.keys(values).length)
          await this.write(map, { type: 'map', values }, 'keep');
        else await this.remove(map);
        return true;
      });
    } catch {
      return false;
    }
  }
  async mapKeys(map: string): Promise<string[]> {
    try {
      return Object.keys(await this.mapValue(map));
    } catch {
      return [];
    }
  }
  async mapRandomKey(map: string): Promise<string | undefined> {
    const keys = await this.mapKeys(map);
    return keys.length
      ? keys[Math.floor(Math.random() * keys.length)]
      : undefined;
  }
  async mapLen(map: string): Promise<number> {
    return (await this.mapKeys(map)).length;
  }

  /** Removes expired rows in bounded batches so normal cache traffic is not
   * blocked by maintenance. */
  async purgeExpired(limit = 1_000): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) return 0;
    try {
      const rows = await this.client().$queryRaw<
        Array<{ namespace: string; key: string }>
      >`
        DELETE FROM cache_entries
        WHERE (namespace, key) IN (
          SELECT namespace, key FROM cache_entries
          WHERE expires_at <= clock_timestamp()
          ORDER BY expires_at
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING namespace, key
      `;
      return rows.length;
    } catch {
      return 0;
    }
  }

  async stats(): Promise<PostgresCacheStats> {
    try {
      const rows = await this.client().$queryRaw<CacheStatsEntry[]>`
        SELECT COUNT(*) FILTER (WHERE expires_at IS NULL OR expires_at > clock_timestamp()) AS entries,
               COALESCE(SUM(octet_length(value)) FILTER (WHERE expires_at IS NULL OR expires_at > clock_timestamp()), 0) AS bytes,
               COUNT(*) FILTER (WHERE expires_at <= clock_timestamp()) AS expired
        FROM cache_entries WHERE namespace = ${this.namespace}
      `;
      const row = rows[0];
      return {
        entries: Number(row?.entries ?? 0),
        bytes: Number(row?.bytes ?? 0),
        expired: Number(row?.expired ?? 0),
      };
    } catch {
      return { entries: 0, bytes: 0, expired: 0 };
    }
  }
}
