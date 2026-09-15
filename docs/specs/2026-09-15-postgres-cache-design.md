# PostgreSQL Cache Design

## Scope

Replace the Redis-backed `Cache` and `SessionCache` services with PostgreSQL-backed, TTL-aware equivalents. Redis remains responsible for Socket.IO coordination, distributed mutexes, throttling, and any pub/sub behaviour.

## Architecture decision

**Problem:** We need durable shared cache and session-cache semantics without making cache consumers depend on Redis-only data structures.

**Pattern:** layered persistence adapter. `CacheProvider` remains the consumer-facing port; a PostgreSQL implementation owns SQL atomicity and expiry. Nest injection selects two namespaces (`cache` and `session`) instead of two Redis database indexes.

```text
Cache consumer
  -> Cache / SessionCache (namespace facade)
  -> PostgresCacheProvider (cache semantics)
  -> Prisma/PostgreSQL cache entries, list entries, map entries

RedisModule
  -> SocketIoRedis / mutex / throttler only
```

The cache is explicitly best-effort: database faults retain the existing neutral return values (`undefined`, `false`, `0`, or `[]`). Values are JSON encoded and never used as a source of record.

## Data model and semantics

One migration creates `cache_entries`, keyed by `(namespace, key)`, with JSONB scalar value, integer counter, and optional `expires_at`; `cache_list_entries`, keyed by `(namespace, key, ordinal)`; and `cache_map_entries`, keyed by `(namespace, map_key, field)`. Every table has an expiry index. A read treats `expires_at <= clock_timestamp()` as absent and removes the expired row in the same SQL operation where practical.

- `set` and `setnx` reject non-positive or non-integer TTL values.
- `increaseWithTtl` uses a single UPSERT so concurrent first increments establish one TTL and later increments do not extend it.
- `getAndDelete`, list pops, and random map selection execute transactionally.
- `ttl` returns remaining milliseconds, `0` for absent/expired rows, matching the current callers' comparison style.
- Lists preserve Redis indexing rules needed by existing callers (`-1` means the final element); maps preserve insertion/update semantics.

## Boundaries and exclusions

No Redis removal is included. In particular, Socket.IO, `Mutex`, rate limiter, worker queues, and websocket adapters remain on Redis because they depend on distributed locks or pub/sub. Migration does not import transient Redis keys; deployment accepts a cold cache.

## Testing

Unit tests cover TTL validation and range normalization. Integration tests exercise all current `Cache` operations with PostgreSQL, including concurrent `setnx`, get-and-delete, expiring counter, list order, map operations, and namespace isolation. The server starts without a cache Redis connection; realtime/mutex test configuration retains Redis.

## Known assumptions

PostgreSQL is already mandatory for AFFiNE's server models, so adding tables does not introduce a new production database. Exact existing callers of negative list indices and map random-selection edge cases will be confirmed during the red-test phase.
