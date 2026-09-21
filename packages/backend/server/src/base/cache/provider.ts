import Redis from 'ioredis';

export interface CacheSetOptions {
  /**
   * in milliseconds
   */
  ttl?: number;
}

const GET_AND_DELETE_LUA = `
local value = redis.call("GET", KEYS[1])
if value then
  redis.call("DEL", KEYS[1])
end
return value
`;

const INCREASE_WITH_TTL_LUA = `
local value = redis.call("INCRBY", KEYS[1], ARGV[1])
if value == tonumber(ARGV[1]) or redis.call("PTTL", KEYS[1]) == -1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
return value
`;

const THROTTLE_LUA = `
local now = redis.call("TIME")
local nowMs = now[1] * 1000 + math.floor(now[2] / 1000)
local blockedUntil = tonumber(redis.call("HGET", KEYS[1], "blockedUntil")) or 0

if blockedUntil > nowMs then
  return {
    tonumber(redis.call("HGET", KEYS[1], "hits")) or 0,
    redis.call("PTTL", KEYS[1]),
    blockedUntil - nowMs
  }
end

if blockedUntil > 0 then
  redis.call("HDEL", KEYS[1], "blockedUntil")
  redis.call("HSET", KEYS[1], "hits", 0)
end

local hits = redis.call("HINCRBY", KEYS[1], "hits", 1)
if hits == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end

local blockTtl = 0
if hits > tonumber(ARGV[2]) then
  blockedUntil = nowMs + tonumber(ARGV[3])
  redis.call("HSET", KEYS[1], "blockedUntil", blockedUntil)
  if redis.call("PTTL", KEYS[1]) < tonumber(ARGV[3]) then
    redis.call("PEXPIRE", KEYS[1], ARGV[3])
  end
  blockTtl = tonumber(ARGV[3])
end

return { hits, redis.call("PTTL", KEYS[1]), blockTtl }
`;

export interface ThrottleOptions {
  /** How long a counting window lives, in milliseconds. */
  ttl: number;
  /** Hits allowed within a window before the caller is blocked. */
  limit: number;
  /** How long a caller stays blocked once it passes the limit, in milliseconds. */
  blockDuration: number;
}

export interface ThrottleResult {
  /** Hits counted in the current window, frozen while the caller is blocked. */
  totalHits: number;
  /** Remaining window lifetime in milliseconds, following the `PTTL` conventions. */
  timeToExpire: number;
  /** Remaining block in milliseconds, `0` when the caller is not blocked. */
  timeToBlockExpire: number;
}

/** A throttle counter is worthless below one millisecond of blocking. */
function blockMillis(blockDuration: number) {
  return Math.max(blockDuration, 1);
}

export function isValidCacheTtl(ttl: unknown): ttl is number {
  return typeof ttl === 'number' && Number.isSafeInteger(ttl) && ttl > 0;
}

/**
 * The operations every cache backend has to offer, modelled after the Redis
 * commands they originally wrapped. Backends implement this contract so a
 * missing or renamed method is a compile error rather than a runtime surprise.
 */
export abstract class CacheProvider {
  // standard operation
  abstract get<T = unknown>(key: string): Promise<T>;
  abstract set<T = unknown>(
    key: string,
    value: T,
    opts?: CacheSetOptions
  ): Promise<boolean>;
  abstract increase(key: string, count?: number): Promise<number>;
  abstract increaseWithTtl(
    key: string,
    ttl: number,
    count?: number
  ): Promise<number>;
  abstract decrease(key: string, count?: number): Promise<number>;
  abstract setnx<T = unknown>(
    key: string,
    value: T,
    opts?: CacheSetOptions
  ): Promise<boolean>;
  abstract delete(key: string): Promise<boolean>;
  abstract getAndDelete<T = unknown>(key: string): Promise<T | undefined>;
  abstract has(key: string): Promise<boolean>;
  /** Remaining lifetime in seconds, `-1` without expiry and `-2` when missing. */
  abstract ttl(key: string): Promise<number>;
  abstract expire(key: string, ttl: number): Promise<boolean>;

  /**
   * Counts one hit against a rate limit and reports whether the caller is now
   * blocked. Reading the counter, incrementing it and installing the block have
   * to happen as one atomic step, or concurrent requests lose hits and slip
   * past the limit.
   *
   * Unlike the other operations this one rejects instead of degrading to a
   * neutral value: a silent `0` would read as "no hits yet" and disable the
   * rate limiter, so the caller has to decide how to survive an unreachable
   * backend.
   */
  abstract throttle(
    key: string,
    opts: ThrottleOptions
  ): Promise<ThrottleResult>;

  // list operations
  abstract pushBack<T = unknown>(key: string, ...values: T[]): Promise<number>;
  abstract pushFront<T = unknown>(key: string, ...values: T[]): Promise<number>;
  abstract len(key: string): Promise<number>;
  abstract list<T = unknown>(
    key: string,
    start: number,
    end: number
  ): Promise<T[]>;
  abstract popFront<T = unknown>(key: string, count?: number): Promise<T[]>;
  abstract popBack<T = unknown>(key: string, count?: number): Promise<T[]>;

  // map operations
  /** Resolves `true` when the field was newly added, the way `HSET` reports it. */
  abstract mapSet<T = unknown>(
    map: string,
    key: string,
    value: T
  ): Promise<boolean>;
  abstract mapIncrease(
    map: string,
    key: string,
    count?: number
  ): Promise<number>;
  abstract mapDecrease(
    map: string,
    key: string,
    count?: number
  ): Promise<number>;
  abstract mapGet<T = unknown>(
    map: string,
    key: string
  ): Promise<T | undefined>;
  abstract mapDelete(map: string, key: string): Promise<boolean>;
  abstract mapKeys(map: string): Promise<string[]>;
  abstract mapRandomKey(map: string): Promise<string | undefined>;
  abstract mapLen(map: string): Promise<number>;
}

export class RedisCacheProvider extends CacheProvider {
  constructor(private readonly redis: Redis) {
    super();
  }

  // standard operation
  async get<T = unknown>(key: string): Promise<T> {
    return this.redis
      .get(key)
      .then(v => {
        if (v) {
          return JSON.parse(v);
        }
        return undefined;
      })
      .catch(() => undefined);
  }

  async set<T = unknown>(
    key: string,
    value: T,
    opts: CacheSetOptions = {}
  ): Promise<boolean> {
    if (isValidCacheTtl(opts.ttl)) {
      return this.redis
        .set(key, JSON.stringify(value), 'PX', opts.ttl)
        .then(() => true)
        .catch(() => false);
    }
    if (opts.ttl !== undefined) {
      return false;
    }

    return this.redis
      .set(key, JSON.stringify(value))
      .then(() => true)
      .catch(() => false);
  }

  async increase(key: string, count: number = 1): Promise<number> {
    return this.redis.incrby(key, count).catch(() => 0);
  }

  async increaseWithTtl(
    key: string,
    ttl: number,
    count: number = 1
  ): Promise<number> {
    if (!isValidCacheTtl(ttl)) return 0;
    return this.redis
      .eval(INCREASE_WITH_TTL_LUA, 1, key, count, ttl)
      .then(value => Number(value))
      .catch(() => 0);
  }

  async decrease(key: string, count: number = 1): Promise<number> {
    return this.redis.decrby(key, count).catch(() => 0);
  }

  async setnx<T = unknown>(
    key: string,
    value: T,
    opts: CacheSetOptions = {}
  ): Promise<boolean> {
    if (isValidCacheTtl(opts.ttl)) {
      return this.redis
        .set(key, JSON.stringify(value), 'PX', opts.ttl, 'NX')
        .then(v => !!v)
        .catch(() => false);
    }
    if (opts.ttl !== undefined) {
      return false;
    }

    return this.redis
      .set(key, JSON.stringify(value), 'NX')
      .then(v => !!v)
      .catch(() => false);
  }

  async delete(key: string): Promise<boolean> {
    return this.redis
      .del(key)
      .then(v => v > 0)
      .catch(() => false);
  }

  async getAndDelete<T = unknown>(key: string): Promise<T | undefined> {
    return this.redis
      .eval(GET_AND_DELETE_LUA, 1, key)
      .then(v => (typeof v === 'string' ? JSON.parse(v) : undefined))
      .catch(() => undefined);
  }

  async has(key: string): Promise<boolean> {
    return this.redis
      .exists(key)
      .then(v => v > 0)
      .catch(() => false);
  }

  async ttl(key: string): Promise<number> {
    return this.redis.ttl(key).catch(() => 0);
  }

  async expire(key: string, ttl: number): Promise<boolean> {
    return this.redis
      .pexpire(key, ttl)
      .then(v => v > 0)
      .catch(() => false);
  }

  async throttle(
    key: string,
    { ttl, limit, blockDuration }: ThrottleOptions
  ): Promise<ThrottleResult> {
    const result = await this.redis.eval(
      THROTTLE_LUA,
      1,
      key,
      ttl,
      limit,
      blockMillis(blockDuration)
    );
    if (!Array.isArray(result) || result.length !== 3) {
      throw new Error('Unexpected Redis throttler response');
    }

    return {
      totalHits: Number(result[0]),
      timeToExpire: Number(result[1]),
      timeToBlockExpire: Number(result[2]),
    };
  }

  // list operations
  async pushBack<T = unknown>(key: string, ...values: T[]): Promise<number> {
    return this.redis
      .rpush(key, ...values.map(v => JSON.stringify(v)))
      .catch(() => 0);
  }

  async pushFront<T = unknown>(key: string, ...values: T[]): Promise<number> {
    return this.redis
      .lpush(key, ...values.map(v => JSON.stringify(v)))
      .catch(() => 0);
  }

  async len(key: string): Promise<number> {
    return this.redis.llen(key).catch(() => 0);
  }

  async list<T = unknown>(
    key: string,
    start: number,
    end: number
  ): Promise<T[]> {
    return this.redis
      .lrange(key, start, end)
      .then(data => data.map(v => JSON.parse(v)))
      .catch(() => []);
  }

  async popFront<T = unknown>(key: string, count: number = 1): Promise<T[]> {
    return this.redis
      .lpop(key, count)
      .then(data => (data ?? []).map(v => JSON.parse(v)))
      .catch(() => []);
  }

  async popBack<T = unknown>(key: string, count: number = 1): Promise<T[]> {
    return this.redis
      .rpop(key, count)
      .then(data => (data ?? []).map(v => JSON.parse(v)))
      .catch(() => []);
  }

  // map operations
  async mapSet<T = unknown>(
    map: string,
    key: string,
    value: T
  ): Promise<boolean> {
    return this.redis
      .hset(map, key, JSON.stringify(value))
      .then(v => v > 0)
      .catch(() => false);
  }

  async mapIncrease(
    map: string,
    key: string,
    count: number = 1
  ): Promise<number> {
    return this.redis.hincrby(map, key, count);
  }

  async mapDecrease(
    map: string,
    key: string,
    count: number = 1
  ): Promise<number> {
    return this.redis.hincrby(map, key, -count);
  }

  async mapGet<T = unknown>(map: string, key: string): Promise<T | undefined> {
    return this.redis
      .hget(map, key)
      .then(v => (v ? JSON.parse(v) : undefined))
      .catch(() => undefined);
  }

  async mapDelete(map: string, key: string): Promise<boolean> {
    return this.redis
      .hdel(map, key)
      .then(v => v > 0)
      .catch(() => false);
  }

  async mapKeys(map: string): Promise<string[]> {
    return this.redis.hkeys(map).catch(() => []);
  }

  async mapRandomKey(map: string): Promise<string | undefined> {
    return this.redis
      .hrandfield(map, 1)
      .then(v =>
        typeof v === 'string'
          ? v
          : Array.isArray(v)
            ? (v[0] as string)
            : undefined
      )
      .catch(() => undefined);
  }

  async mapLen(map: string): Promise<number> {
    return this.redis.hlen(map).catch(() => 0);
  }
}
