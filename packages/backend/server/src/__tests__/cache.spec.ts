import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { TestingModule } from '@nestjs/testing';
import test from 'ava';

import { FunctionalityModules } from '../app.module';
import { Cache, type CacheBackend, SessionCache } from '../base/cache';
import { ConfigModule } from '../base/config';
import { createTestingModule } from './utils';

const backends = ['redis', 'postgres'] as const satisfies CacheBackend[];
type Backend = (typeof backends)[number];

interface Fixture {
  module: TestingModule;
  cache: Cache;
  sessionCache: SessionCache;
  key: (name: string) => string;
}

const fixtures = new Map<Backend, Fixture>();

function fixture(backend: Backend): Fixture {
  const found = fixtures.get(backend);
  if (!found) {
    throw new Error(`Cache fixture for the ${backend} backend is missing`);
  }
  return found;
}

test.before(async () => {
  for (const backend of backends) {
    const module = await createTestingModule({
      imports: [
        ...FunctionalityModules,
        ConfigModule.override({ cache: { provider: backend } }),
      ],
    });
    const prefix = `test:${backend}:${randomUUID()}:`;
    fixtures.set(backend, {
      module,
      cache: module.get(Cache),
      sessionCache: module.get(SessionCache),
      key: name => `${prefix}${name}`,
    });
  }
});

test.after.always(async () => {
  for (const { module } of fixtures.values()) {
    await module.close();
  }
});

for (const backend of backends) {
  const name = (scenario: string) => `${backend}: ${scenario}`;

  test(name('should be able to set normal cache'), async t => {
    const { cache, key } = fixture(backend);
    t.true(await cache.set(key('test'), 1));
    t.is(await cache.get<number>(key('test')), 1);

    t.true(await cache.has(key('test')));
    t.true(await cache.delete(key('test')));
    t.is(await cache.get(key('test')), undefined);

    t.true(await cache.set(key('test'), { a: 1 }));
    t.deepEqual(await cache.get(key('test')), { a: 1 });
  });

  test(name('should be able to set cache with non-exiting flag'), async t => {
    const { cache, key } = fixture(backend);
    t.true(await cache.setnx(key('test-nx'), 1));
    t.false(await cache.setnx(key('test-nx'), 2));
    t.is(await cache.get(key('test-nx')), 1);
  });

  test(name('should be able to set cache with ttl'), async t => {
    const { cache, key } = fixture(backend);
    t.true(await cache.set(key('test-ttl'), 1));
    t.is(await cache.get(key('test-ttl')), 1);

    t.true(await cache.expire(key('test-ttl'), 1 * 1000));
    const ttl = await cache.ttl(key('test-ttl'));
    t.true(ttl <= 1);
    t.true(ttl > 0);
  });

  test(name('should reject invalid ttl options'), async t => {
    const { cache, key } = fixture(backend);
    t.false(await cache.set(key('test-invalid-ttl'), 1, { ttl: 0 }));
    t.is(await cache.get(key('test-invalid-ttl')), undefined);
    t.false(await cache.setnx(key('test-invalid-ttl-nx'), 1, { ttl: 0 }));
    t.is(await cache.get(key('test-invalid-ttl-nx')), undefined);
  });

  test(name('should be able to incr/decr number cache'), async t => {
    const { cache, key } = fixture(backend);
    t.true(await cache.set(key('test-incr'), 1));
    t.is(await cache.increase(key('test-incr')), 2);
    t.is(await cache.increase(key('test-incr')), 3);
    t.is(await cache.decrease(key('test-incr')), 2);
    t.is(await cache.decrease(key('test-incr')), 1);

    // increase an nonexists number
    t.is(await cache.increase(key('test-incr2')), 1);
    t.is(await cache.increase(key('test-incr2')), 2);

    const expiringKey = key('test-incr-with-ttl');
    t.is(await cache.increaseWithTtl(expiringKey, 1000), 1);
    t.is(await cache.increaseWithTtl(expiringKey, 1000), 2);
    t.true((await cache.ttl(expiringKey)) > 0);
  });

  test(name('should be able to manipulate list cache'), async t => {
    const { cache, key } = fixture(backend);
    t.is(await cache.pushBack(key('test-list'), 1), 1);
    t.is(await cache.pushBack(key('test-list'), 2, 3, 4), 4);
    t.is(await cache.len(key('test-list')), 4);

    t.deepEqual(await cache.list(key('test-list'), 1, -1), [2, 3, 4]);

    t.deepEqual(await cache.popFront(key('test-list'), 2), [1, 2]);
    t.deepEqual(await cache.popBack(key('test-list'), 1), [4]);

    t.is(await cache.pushBack(key('test-list2'), { a: 1 }), 1);
    t.deepEqual(await cache.popFront(key('test-list2'), 1), [{ a: 1 }]);
  });

  test(name('should be able to manipulate map cache'), async t => {
    const { cache, key } = fixture(backend);
    t.is(await cache.mapSet(key('test-map'), 'a', 1), true);
    t.is(await cache.mapSet(key('test-map'), 'b', 2), true);
    t.is(await cache.mapLen(key('test-map')), 2);

    t.is(await cache.mapGet(key('test-map'), 'a'), 1);
    t.is(await cache.mapGet(key('test-map'), 'b'), 2);

    t.is(await cache.mapIncrease(key('test-map'), 'a'), 2);
    t.is(await cache.mapIncrease(key('test-map'), 'a'), 3);
    t.is(await cache.mapDecrease(key('test-map'), 'b', 3), -1);

    const keys = await cache.mapKeys(key('test-map'));
    t.deepEqual(keys, ['a', 'b']);

    const randomKey = await cache.mapRandomKey(key('test-map'));
    t.truthy(randomKey);
    t.true(keys.includes(randomKey!));

    t.is(await cache.mapDelete(key('test-map'), 'a'), true);
    t.is(await cache.mapGet(key('test-map'), 'a'), undefined);
  });

  test(
    name('should atomically consume values and isolate cache namespaces'),
    async t => {
      const { cache, sessionCache, key } = fixture(backend);
      const consumeKey = key('consume');
      t.true(await cache.set(consumeKey, { value: 1 }));
      t.deepEqual(await cache.getAndDelete(consumeKey), { value: 1 });
      t.is(await cache.get(consumeKey), undefined);

      const sharedKey = key('namespace');
      t.true(await cache.set(sharedKey, 'cache'));
      t.true(await sessionCache.set(sharedKey, 'session'));
      t.is(await cache.get(sharedKey), 'cache');
      t.is(await sessionCache.get(sharedKey), 'session');
    }
  );

  // Regression: the login rate limiter counts attempts with `increaseWithTtl`.
  // Losing the expiry on the second call leaves the counter alive forever and
  // permanently locks the account out.
  test(
    name('should keep the expiry while counting with increaseWithTtl'),
    async t => {
      const { cache, key } = fixture(backend);
      const counter = key('rate-limit');

      t.is(await cache.increaseWithTtl(counter, 60 * 1000), 1);
      t.is(await cache.increaseWithTtl(counter, 60 * 1000), 2);
      t.is(await cache.increaseWithTtl(counter, 60 * 1000), 3);

      const ttl = await cache.ttl(counter);
      t.true(ttl > 0);
      t.true(ttl <= 60);
    }
  );

  test(name('should keep an existing expiry when incrementing'), async t => {
    const { cache, key } = fixture(backend);
    const counter = key('incr-keeps-ttl');

    t.true(await cache.set(counter, 1, { ttl: 60 * 1000 }));
    t.is(await cache.increase(counter), 2);

    const ttl = await cache.ttl(counter);
    t.true(ttl > 0);
    t.true(ttl <= 60);
  });

  test(
    name('should keep an existing expiry when pushing to a list'),
    async t => {
      const { cache, key } = fixture(backend);
      const list = key('list-keeps-ttl');

      t.is(await cache.pushBack(list, 1), 1);
      t.true(await cache.expire(list, 60 * 1000));
      t.is(await cache.pushBack(list, 2), 2);

      const ttl = await cache.ttl(list);
      t.true(ttl > 0);
      t.true(ttl <= 60);
    }
  );

  test(
    name('should keep an existing expiry when writing to a map'),
    async t => {
      const { cache, key } = fixture(backend);
      const map = key('map-keeps-ttl');

      t.true(await cache.mapSet(map, 'a', 1));
      t.true(await cache.expire(map, 60 * 1000));
      t.true(await cache.mapSet(map, 'b', 2));
      t.is(await cache.mapIncrease(map, 'a'), 2);

      const ttl = await cache.ttl(map);
      t.true(ttl > 0);
      t.true(ttl <= 60);
    }
  );

  test(
    name('should drop a previous expiry when overwriting a value'),
    async t => {
      const { cache, key } = fixture(backend);
      const overwritten = key('set-clears-ttl');

      t.true(await cache.set(overwritten, 1, { ttl: 60 * 1000 }));
      t.true(await cache.set(overwritten, 2));

      t.is(await cache.ttl(overwritten), -1);
    }
  );

  test(name('should report ttl with the redis conventions'), async t => {
    const { cache, key } = fixture(backend);

    t.is(await cache.ttl(key('ttl-missing')), -2);

    t.true(await cache.set(key('ttl-persistent'), 1));
    t.is(await cache.ttl(key('ttl-persistent')), -1);
  });

  test(name('should stop resolving entries once they expire'), async t => {
    const { cache, key } = fixture(backend);
    const expiring = key('expiring');

    t.true(await cache.set(expiring, 1, { ttl: 300 }));
    t.is(await cache.get(expiring), 1);

    await delay(600);

    t.is(await cache.get(expiring), undefined);
    t.false(await cache.has(expiring));
    t.is(await cache.ttl(expiring), -2);
  });

  test(name('should not lose concurrent increments'), async t => {
    const { cache, key } = fixture(backend);
    const counter = key('concurrent');

    await Promise.all(Array.from({ length: 8 }, () => cache.increase(counter)));

    t.is(await cache.get<number>(counter), 8);
  });

  // The daily unique visitor counter relies on `mapSet` telling it whether the
  // visitor was seen before, the way `HSET` reports a newly added field.
  test(name('should report whether a map field was newly added'), async t => {
    const { cache, key } = fixture(backend);
    const visitors = key('unique-visitors');

    t.true(await cache.mapSet(visitors, 'alice', true));
    t.false(await cache.mapSet(visitors, 'alice', true));
    t.true(await cache.mapSet(visitors, 'bob', true));
    t.is(await cache.mapLen(visitors), 2);
  });

  test(name('should count throttle hits and block past the limit'), async t => {
    const { cache, key } = fixture(backend);
    const limiter = key('throttle');
    const opts = { ttl: 60_000, limit: 2, blockDuration: 30_000 };

    const first = await cache.throttle(limiter, opts);
    t.is(first.totalHits, 1);
    t.is(first.timeToBlockExpire, 0);
    t.true(first.timeToExpire > 0);
    t.true(first.timeToExpire <= 60_000);

    t.is((await cache.throttle(limiter, opts)).totalHits, 2);

    const blocking = await cache.throttle(limiter, opts);
    t.is(blocking.totalHits, 3);
    t.is(blocking.timeToBlockExpire, 30_000);

    // A blocked caller no longer advances the counter.
    const blocked = await cache.throttle(limiter, opts);
    t.is(blocked.totalHits, 3);
    t.true(blocked.timeToBlockExpire > 0);
    t.true(blocked.timeToBlockExpire <= 30_000);
  });

  test(name('should keep the entry alive for the whole block'), async t => {
    const { cache, key } = fixture(backend);
    const limiter = key('throttle-outlasting-block');
    const opts = { ttl: 1_000, limit: 1, blockDuration: 60_000 };

    t.is((await cache.throttle(limiter, opts)).totalHits, 1);

    const blocking = await cache.throttle(limiter, opts);
    t.is(blocking.timeToBlockExpire, 60_000);
    // Expiring the counter after a second would release the block early.
    t.true(blocking.timeToExpire > 1_000);
  });

  test(name('should restart counting once the block expires'), async t => {
    const { cache, key } = fixture(backend);
    const limiter = key('throttle-expired-block');
    const opts = { ttl: 60_000, limit: 1, blockDuration: 300 };

    t.is((await cache.throttle(limiter, opts)).totalHits, 1);
    t.is((await cache.throttle(limiter, opts)).timeToBlockExpire, 300);

    await delay(600);

    const released = await cache.throttle(limiter, opts);
    t.is(released.totalHits, 1);
    t.is(released.timeToBlockExpire, 0);
  });

  // A lost hit lets a caller slip past the limit, so counting has to stay
  // atomic across concurrent requests rather than read-modify-write.
  test(name('should not lose concurrent throttle hits'), async t => {
    const { cache, key } = fixture(backend);
    const limiter = key('throttle-concurrent');
    const opts = { ttl: 60_000, limit: 100, blockDuration: 60_000 };

    const hits = await Promise.all(
      Array.from({ length: 8 }, () => cache.throttle(limiter, opts))
    );

    t.deepEqual(
      hits.map(hit => hit.totalHits).sort((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 7, 8]
    );
  });
}
