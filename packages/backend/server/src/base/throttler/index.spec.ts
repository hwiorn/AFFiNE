import { randomUUID } from 'node:crypto';

import test from 'ava';
import Sinon from 'sinon';

import {
  createModule,
  type TestingModule,
} from '../../__tests__/create-module';
import { Cache } from '../cache';
import { type CacheBackend } from '../cache/config';
import { ConfigModule } from '../config';
import { ThrottlerStorage } from './index';

const backends = ['redis', 'postgres'] as const satisfies CacheBackend[];

// Built one after another: two runtime migrations racing each other fail.
const modules = new Map<CacheBackend, TestingModule>();
for (const provider of backends) {
  modules.set(
    provider,
    await createModule({
      imports: [ConfigModule.override({ cache: { provider } })],
    })
  );
}

test.after.always(async () => {
  await Promise.all([...modules.values()].map(module => module.close()));
});

/**
 * `increment` falls back to the in-process storage while testing, so every
 * scenario below has to present itself as a deployed server to reach the
 * shared cache at all.
 */
async function asDeployed<T>(run: () => Promise<T>): Promise<T> {
  const testingEnv = globalThis.env;
  globalThis.env = new Proxy(testingEnv, {
    get: (target, property, receiver) =>
      property === 'testing' ? false : Reflect.get(target, property, receiver),
  });
  try {
    return await run();
  } finally {
    globalThis.env = testingEnv;
  }
}

for (const backend of backends) {
  const module = modules.get(backend)!;
  const name = (scenario: string) => `${backend}: ${scenario}`;

  test.serial(name('should count hits in the shared cache'), async t => {
    const storage = module.get(ThrottlerStorage);
    const key = `throttler:${randomUUID()}`;

    const first = await asDeployed(() =>
      storage.increment(key, 60_000, 2, 30_000, 'default')
    );
    t.is(first.totalHits, 1);
    t.false(first.isBlocked);
    // Seconds, not the milliseconds the cache reports.
    t.true(first.timeToExpire > 0);
    t.true(first.timeToExpire <= 60);

    // A second process reads the same counter, which the in-process storage
    // could never provide.
    const other = module.get(Cache);
    const shared = await other.throttle(key, {
      ttl: 60_000,
      limit: 2,
      blockDuration: 30_000,
    });
    t.is(shared.totalHits, 2);

    const blocked = await asDeployed(() =>
      storage.increment(key, 60_000, 2, 30_000, 'default')
    );
    t.is(blocked.totalHits, 3);
    t.true(blocked.isBlocked);
    t.is(blocked.timeToBlockExpire, 30);
  });

  test.serial(name('should fall back when the cache is down'), async t => {
    const storage = module.get(ThrottlerStorage);
    const key = `throttler:${randomUUID()}`;
    const broken = Sinon.stub(module.get(Cache), 'throttle').rejects(
      new Error('cache unavailable')
    );

    try {
      const result = await asDeployed(() =>
        storage.increment(key, 60_000, 2, 30_000, 'default')
      );
      t.is(result.totalHits, 1);
      t.false(result.isBlocked);
    } finally {
      broken.restore();
    }
  });
}
