import { AsyncLocalStorage } from 'node:async_hooks';

import { Prisma, PrismaClient } from '@prisma/client';

import { type CacheSetOptions, isValidCacheTtl } from './provider';

type StoredValue =
  | { type: 'value'; value: unknown }
  | { type: 'list'; values: unknown[] }
  | { type: 'map'; values: Record<string, unknown> };

type CacheEntry = { value: string };
type TtlEntry = { ttl: number | null };
type CacheStatsEntry = { entries: bigint; bytes: bigint; expired: bigint };

export type PostgresCacheStats = {
  entries: number;
  bytes: number;
  expired: number;
};

/**
 * A small PostgreSQL-backed cache namespace. Every mutation takes a transaction
 * advisory lock for its key, which gives Redis-like atomicity even when the row
 * does not exist yet.
 */
export class PostgresCacheProvider {
  private readonly transaction =
    new AsyncLocalStorage<Prisma.TransactionClient>();

  constructor(
    private readonly db: PrismaClient,
    private readonly namespace: string
  ) {}

  private client() {
    return this.transaction.getStore() ?? this.db;
  }

  private async locked<T>(
    key: string,
    operation: () => Promise<T>
  ): Promise<T> {
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${`${this.namespace}\0${key}`}))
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
    if (!rows[0]) return undefined;
    try {
      return JSON.parse(rows[0].value) as StoredValue;
    } catch {
      return undefined;
    }
  }

  private async write(
    key: string,
    value: StoredValue,
    ttl?: number
  ): Promise<void> {
    // Every caller that supplies a TTL validates it before reaching this
    // low-level write helper. Keeping the branch explicit also preserves the
    // distinction between no expiry and a millisecond duration.
    const expiresAt = ttl === undefined ? null : new Date(Date.now() + ttl);
    await this.client().$executeRaw`
      INSERT INTO cache_entries (namespace, key, value, expires_at)
      VALUES (${this.namespace}, ${key}, ${JSON.stringify(value)}, ${expiresAt})
      ON CONFLICT (namespace, key) DO UPDATE
      SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
    `;
  }

  private async remove(key: string): Promise<boolean> {
    const deleted = await this.client().$executeRaw`
      DELETE FROM cache_entries WHERE namespace = ${this.namespace} AND key = ${key}
    `;
    return deleted > 0;
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    try {
      const entry = await this.entry(key);
      return entry?.type === 'value' ? (entry.value as T) : undefined;
    } catch {
      return undefined;
    }
  }

  async set<T = unknown>(
    key: string,
    value: T,
    opts: CacheSetOptions = {}
  ): Promise<boolean> {
    if (opts.ttl !== undefined && !isValidCacheTtl(opts.ttl)) return false;
    try {
      await this.locked(key, () =>
        this.write(key, { type: 'value', value }, opts.ttl)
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
      return await this.locked(key, async () => {
        if (await this.entry(key)) return false;
        await this.write(key, { type: 'value', value }, opts.ttl);
        return true;
      });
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
          current ? undefined : ttl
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
      return await this.locked(key, () => this.remove(key));
    } catch {
      return false;
    }
  }

  async getAndDelete<T = unknown>(key: string): Promise<T | undefined> {
    try {
      return await this.locked(key, async () => {
        const value = await this.get<T>(key);
        await this.remove(key);
        return value;
      });
    } catch {
      return undefined;
    }
  }

  async has(key: string): Promise<boolean> {
    return (await this.entry(key)) !== undefined;
  }

  async ttl(key: string): Promise<number> {
    try {
      const rows = await this.client().$queryRaw<TtlEntry[]>`
        -- CacheProvider.ttl() historically delegates to Redis TTL, whose
        -- public unit is seconds. Keep callers such as invite-link expiry
        -- calculations compatible with that contract.
        SELECT CEIL(EXTRACT(EPOCH FROM expires_at - clock_timestamp())) AS ttl
        FROM cache_entries
        WHERE namespace = ${this.namespace} AND key = ${key}
          AND expires_at > clock_timestamp()
      `;
      return Number(rows[0]?.ttl ?? 0);
    } catch {
      return 0;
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

  private async listValue(key: string): Promise<unknown[]> {
    const entry = await this.entry(key);
    return entry?.type === 'list' ? entry.values : [];
  }

  async pushBack<T = unknown>(key: string, ...values: T[]): Promise<number> {
    try {
      return await this.locked(key, async () => {
        const list = await this.listValue(key);
        list.push(...values);
        await this.write(key, { type: 'list', values: list });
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
        await this.write(key, { type: 'list', values: list });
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
        if (list.length) await this.write(key, { type: 'list', values: list });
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
        await this.write(map, { type: 'map', values });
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
        await this.write(map, { type: 'map', values });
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
          await this.write(map, { type: 'map', values });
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

  /** Invalidates a namespace-local key prefix using parameterized SQL. */
  async deleteByPrefix(prefix: string): Promise<number> {
    try {
      const deleted = await this.client().$executeRaw`
        DELETE FROM cache_entries
        WHERE namespace = ${this.namespace}
          AND key LIKE ${`${prefix.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`} ESCAPE '\\'
      `;
      return deleted;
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
