# PostgreSQL Cache Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-dev` skill (recommended) or this skill's EXECUTE mode. Steps use `- [ ]` syntax for tracking.

**Goal:** Serve `Cache` and `SessionCache` through PostgreSQL with existing caller semantics and no cache Redis dependency.
**Architecture:** Keep the `CacheProvider` public API; replace its ioredis implementation with a SQL adapter divided into scalar/counter, list, and map repositories. Redis remains loaded only for non-cache services.
**Tech Stack:** NestJS, Prisma/PostgreSQL, SQL migrations, AVA.
**Spec:** docs/specs/2026-09-15-postgres-cache-design.md
**Allium:** docs/requirements/2026-09-15-postgres-cache.allium

---

## File map

- Create: `packages/backend/server/migrations/<timestamp>_postgres_cache/migration.sql` — cache tables, constraints, and expiry indexes.
- Create: `packages/backend/server/src/base/cache/postgres-provider.ts` — PostgreSQL implementation of the cache port.
- Modify: `packages/backend/server/src/base/cache/instances.ts` — namespace-specific Nest providers using Prisma.
- Modify: `packages/backend/server/src/base/cache/provider.ts` — extract interface/TTL validation from Redis implementation, then remove ioredis coupling.
- Modify: `packages/backend/server/src/app.module.ts` — preserve RedisModule only as non-cache infrastructure.
- Modify: `packages/backend/server/src/__tests__/cache.spec.ts` — preserve and extend cache integration coverage.
- Create: `packages/backend/server/src/__tests__/cache-concurrency.spec.ts` — atomicity and namespace tests.

### Task 1: Establish migration and expiry behaviour

- [ ] **Step 1: Write the failing migration integration tests**

```ts
test('expired values are invisible and removed', async t => {
  await cache.set(key('expired'), { value: 1 }, { ttl: 1 });
  await new Promise(resolve => setTimeout(resolve, 5));
  t.is(await cache.get(key('expired')), undefined);
});
```

- [ ] **Step 2: Run test — must fail**
Run: `yarn workspace @affine/server test cache.spec.ts`
Expected: FAIL because the PostgreSQL cache provider/table does not exist.

- [ ] **Step 3: Add migration**

```sql
CREATE TABLE "cache_entries" (
  "namespace" text NOT NULL,
  "key" text NOT NULL,
  "value" jsonb,
  "counter" bigint,
  "expires_at" timestamptz,
  PRIMARY KEY ("namespace", "key"),
  CHECK (("value" IS NULL) <> ("counter" IS NULL))
);
CREATE INDEX "cache_entries_expires_at_idx" ON "cache_entries" ("expires_at");
```

- [ ] **Step 4: Run migration test — must pass**
Run: `yarn workspace @affine/server prisma migrate deploy && yarn workspace @affine/server test cache.spec.ts`
Expected: expiry test reaches the provider and passes after implementation in Task 2.

- [ ] **Step 5: Commit**
`git commit -am "feat(server): add postgres cache schema"`

### Task 2: Implement scalar and counter operations

- [ ] **Step 1: Write failing atomicity tests**

```ts
test('setnx and getAndDelete are atomic', async t => {
  const writes = await Promise.all([cache.setnx(key('once'), 1), cache.setnx(key('once'), 2)]);
  t.deepEqual(writes.sort(), [false, true]);
  t.deepEqual(await Promise.all([cache.getAndDelete(key('once')), cache.getAndDelete(key('once'))]), [1, undefined]);
});
```

- [ ] **Step 2: Run test — must fail**
Run: `yarn workspace @affine/server test cache-concurrency.spec.ts`
Expected: FAIL because the Redis-dependent provider cannot receive Prisma.

- [ ] **Step 3: Implement parameterized SQL operations**

```ts
await this.db.$queryRaw<boolean[]>`
  INSERT INTO cache_entries (namespace, key, value, expires_at)
  VALUES (${this.namespace}, ${key}, ${JSON.stringify(value)}::jsonb,
          CASE WHEN ${ttl}::bigint IS NULL THEN NULL ELSE clock_timestamp() + ${ttl} * interval '1 millisecond' END)
  ON CONFLICT (namespace, key) DO NOTHING
  RETURNING true;
`;
```

- [ ] **Step 4: Run tests — must pass**
Run: `yarn workspace @affine/server test cache.spec.ts cache-concurrency.spec.ts`
Expected: PASS for scalar, TTL, `setnx`, counters, and `getAndDelete`.

- [ ] **Step 5: Commit**
`git commit -am "feat(server): store cache values in postgres"`

### Task 3: Implement list and map operations

- [ ] **Step 1: Write failing list/map parity tests**

```ts
test('list range and map namespace remain isolated', async t => {
  await cache.pushBack(key('list'), 'a', 'b', 'c');
  t.deepEqual(await cache.list(key('list'), 1, -1), ['b', 'c']);
  await cache.mapSet(key('map'), 'x', 1);
  t.is(await sessionCache.mapGet(key('map'), 'x'), undefined);
});
```

- [ ] **Step 2: Run test — must fail**
Run: `yarn workspace @affine/server test cache.spec.ts`
Expected: FAIL for unimplemented PostgreSQL list/map operations.

- [ ] **Step 3: Implement ordinal list rows and map rows in transactions**

```ts
return this.db.$transaction(async tx => {
  const row = await tx.$queryRaw<CacheListRow[]>`SELECT * FROM cache_list_entries WHERE namespace = ${this.namespace} AND key = ${key} ORDER BY ordinal ASC FOR UPDATE`;
  return row;
});
```

- [ ] **Step 4: Run tests — must pass**
Run: `yarn workspace @affine/server test cache.spec.ts cache-concurrency.spec.ts`
Expected: PASS for all list/map operations and session isolation.

- [ ] **Step 5: Commit**
`git commit -am "feat(server): support postgres cache collections"`

### Task 4: Wire Nest services and verify Redis boundary

- [ ] **Step 1: Write failing injection test**

```ts
test('cache module resolves without CacheRedis', async t => {
  t.truthy(module.get(Cache));
  t.truthy(module.get(SessionCache));
});
```

- [ ] **Step 2: Run test — must fail**
Run: `yarn workspace @affine/server test cache.spec.ts`
Expected: FAIL until `Cache` and `SessionCache` inject Prisma rather than `CacheRedis`/`SessionRedis`.

- [ ] **Step 3: Inject Prisma and namespace facades**

```ts
export class Cache extends PostgresCacheProvider {
  constructor(prisma: PrismaClient) { super(prisma, 'cache'); }
}
export class SessionCache extends PostgresCacheProvider {
  constructor(prisma: PrismaClient) { super(prisma, 'session'); }
}
```

- [ ] **Step 4: Run verification**
Run: `yarn workspace @affine/server test cache.spec.ts cache-concurrency.spec.ts && yarn workspace @affine/server typecheck`
Expected: PASS; Redis-dependent integration suites remain configured independently.

- [ ] **Step 5: Commit**
`git commit -am "refactor(server): decouple cache from redis"`
