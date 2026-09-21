import test from 'ava';

import type { Cache } from '../../../base';
import { CodexDeviceAuthService } from './codex-device-auth';

const response = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/**
 * Stands in for the shared Redis cache. Attempts must live outside process
 * memory so a start and its completion may land on different replicas.
 */
class FakeCache {
  readonly entries = new Map<string, { value: unknown; ttl?: number }>();
  writable = true;

  async get<T>(key: string) {
    return this.entries.get(key)?.value as T | undefined;
  }

  async set<T>(key: string, value: T, opts: { ttl?: number } = {}) {
    if (!this.writable) return false;
    this.entries.set(key, { value, ttl: opts.ttl });
    return true;
  }

  async delete(key: string) {
    return this.entries.delete(key);
  }

  only() {
    const [entry] = this.entries.entries();
    if (!entry) throw new Error('no attempt stored');
    return { key: entry[0], value: entry[1].value as { expiresAt: number } };
  }
}

function service() {
  const cache = new FakeCache();
  return {
    cache,
    service: new CodexDeviceAuthService(cache as unknown as Cache),
  };
}

async function withFetch<T>(
  handler: typeof globalThis.fetch,
  run: () => Promise<T>
) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

const userCodeResponse = () =>
  response(200, {
    device_auth_id: 'device-id',
    user_code: 'ABCD-EFGH',
    interval: 3,
  });

test.serial(
  'keeps polling pending device authorization without exposing tokens',
  async t => {
    const { service: auth } = service();
    const calls: string[] = [];
    await withFetch(
      async input => {
        calls.push(String(input));
        return calls.length === 1 ? userCodeResponse() : response(403, {});
      },
      async () => {
        const attempt = await auth.start('workspace', 'user');
        t.is(attempt.userCode, 'ABCD-EFGH');
        t.is(await auth.complete(attempt.attemptId, 'workspace', 'user'), null);
      }
    );
  }
);

test.serial(
  'exchanges an approved device code for an encrypted-profile credential',
  async t => {
    const { cache, service: auth } = service();
    let call = 0;
    await withFetch(
      async () => {
        call += 1;
        if (call === 1) return userCodeResponse();
        if (call === 2)
          return response(200, {
            authorization_code: 'code',
            code_verifier: 'verifier',
          });
        return response(200, {
          access_token: 'access',
          refresh_token: 'refresh',
        });
      },
      async () => {
        const attempt = await auth.start('workspace', 'user');
        const credential = await auth.complete(
          attempt.attemptId,
          'workspace',
          'user'
        );
        t.deepEqual(JSON.parse(credential ?? '{}'), {
          type: 'codex_oauth',
          access_token: 'access',
          refresh_token: 'refresh',
        });
        t.is(cache.entries.size, 0, 'the consumed attempt is cleared');
      }
    );
  }
);

test.serial(
  'stores the pending attempt outside process memory with an expiry',
  async t => {
    const { cache, service: auth } = service();
    let call = 0;
    await withFetch(
      async () => {
        call += 1;
        return call === 1 ? userCodeResponse() : response(403, {});
      },
      async () => {
        const attempt = await auth.start('workspace', 'user');
        const stored = cache.only();
        t.true(stored.key.includes(attempt.attemptId));
        t.true(
          (cache.entries.get(stored.key)?.ttl ?? 0) > 0,
          'the attempt expires on its own'
        );
        t.is(
          await new CodexDeviceAuthService(cache as never).complete(
            attempt.attemptId,
            'workspace',
            'user'
          ),
          null,
          'another replica can complete the same attempt'
        );
      }
    );
  }
);

test.serial('rejects an attempt that has already expired', async t => {
  const { cache, service: auth } = service();
  await withFetch(
    async () => userCodeResponse(),
    async () => {
      const attempt = await auth.start('workspace', 'user');
      cache.only().value.expiresAt = Date.now() - 1;
      await t.throwsAsync(
        auth.complete(attempt.attemptId, 'workspace', 'user'),
        { message: 'codex_device_code_expired' }
      );
      t.is(cache.entries.size, 0, 'the expired attempt is cleaned up');
    }
  );
});

test.serial(
  'refuses a completion from another workspace or user without discarding the attempt',
  async t => {
    const { cache, service: auth } = service();
    let call = 0;
    await withFetch(
      async () => {
        call += 1;
        return call === 1 ? userCodeResponse() : response(403, {});
      },
      async () => {
        const attempt = await auth.start('workspace', 'user');
        await t.throwsAsync(
          auth.complete(attempt.attemptId, 'other-workspace', 'user'),
          { message: 'codex_device_code_expired' }
        );
        await t.throwsAsync(
          auth.complete(attempt.attemptId, 'workspace', 'other-user'),
          { message: 'codex_device_code_expired' }
        );
        t.is(cache.entries.size, 1, 'the owner keeps their pending attempt');
        t.is(await auth.complete(attempt.attemptId, 'workspace', 'user'), null);
      }
    );
  }
);

test.serial(
  'keeps the attempt when the token exchange fails so the user can retry',
  async t => {
    const { cache, service: auth } = service();
    let call = 0;
    await withFetch(
      async () => {
        call += 1;
        if (call === 1) return userCodeResponse();
        if (call === 2 || call === 4)
          return response(200, {
            authorization_code: 'code',
            code_verifier: 'verifier',
          });
        if (call === 3) return response(500, {});
        return response(200, {
          access_token: 'access',
          refresh_token: 'refresh',
        });
      },
      async () => {
        const attempt = await auth.start('workspace', 'user');
        await t.throwsAsync(
          auth.complete(attempt.attemptId, 'workspace', 'user'),
          { message: 'codex_token_exchange_failed' }
        );
        t.is(cache.entries.size, 1);
        t.truthy(await auth.complete(attempt.attemptId, 'workspace', 'user'));
      }
    );
  }
);

test.serial('fails the start when the attempt cannot be stored', async t => {
  const { cache, service: auth } = service();
  cache.writable = false;
  await withFetch(
    async () => userCodeResponse(),
    async () => {
      await t.throwsAsync(auth.start('workspace', 'user'), {
        message: 'codex_device_code_unavailable',
      });
    }
  );
});
