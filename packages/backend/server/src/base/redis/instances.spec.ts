import test from 'ava';

import {
  createModule,
  type TestingModule,
} from '../../__tests__/create-module';
import { type CacheBackend } from '../cache/config';
import { Config, ConfigModule } from '../config';
import { CacheRedis } from './instances';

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
 * Every client is lazy while testing, so the connection policy only becomes
 * observable once the process presents itself as a deployed server.
 */
function asDeployed<T>(build: () => T): T {
  const testingEnv = globalThis.env;
  globalThis.env = new Proxy(testingEnv, {
    get: (target, property, receiver) =>
      property === 'testing' ? false : Reflect.get(target, property, receiver),
  });
  try {
    return build();
  } finally {
    globalThis.env = testingEnv;
  }
}

function clientFor(backend: CacheBackend) {
  const client = asDeployed(
    () => new CacheRedis(modules.get(backend)!.get(Config))
  );
  // `onModuleInit` installs the real handler; without one an unreachable
  // server would surface as an unhandled error event.
  client.on('error', () => {});
  return client;
}

// This global module constructs the client whatever `cache.provider` says, so
// a PostgreSQL deployment would otherwise still need a reachable Redis server.
test.serial('should not dial redis when postgres holds the cache', t => {
  const client = clientFor('postgres');

  try {
    t.true(client.options.lazyConnect);
    t.is(client.status, 'wait');
  } finally {
    client.disconnect();
  }
});

test.serial('should dial redis when it holds the cache', t => {
  const client = clientFor('redis');

  try {
    t.falsy(client.options.lazyConnect);
    t.not(client.status, 'wait');
  } finally {
    client.disconnect();
  }
});
