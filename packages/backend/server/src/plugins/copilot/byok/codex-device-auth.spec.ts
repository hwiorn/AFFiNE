import test from 'ava';

import { CodexDeviceAuthService } from './codex-device-auth';

const response = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

test.serial(
  'keeps polling pending device authorization without exposing tokens',
  async t => {
    const original = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = async input => {
      calls.push(String(input));
      return calls.length === 1
        ? response(200, {
            device_auth_id: 'device-id',
            user_code: 'ABCD-EFGH',
            interval: 3,
          })
        : response(403, {});
    };
    try {
      const service = new CodexDeviceAuthService();
      const attempt = await service.start('workspace', 'user');
      t.is(attempt.userCode, 'ABCD-EFGH');
      t.is(
        await service.complete(attempt.attemptId, 'workspace', 'user'),
        null
      );
    } finally {
      globalThis.fetch = original;
    }
  }
);

test.serial(
  'exchanges an approved device code for an encrypted-profile credential',
  async t => {
    const original = globalThis.fetch;
    let call = 0;
    globalThis.fetch = async () => {
      call += 1;
      if (call === 1)
        return response(200, {
          device_auth_id: 'device-id',
          user_code: 'ABCD',
        });
      if (call === 2)
        return response(200, {
          authorization_code: 'code',
          code_verifier: 'verifier',
        });
      return response(200, {
        access_token: 'access',
        refresh_token: 'refresh',
      });
    };
    try {
      const service = new CodexDeviceAuthService();
      const attempt = await service.start('workspace', 'user');
      const credential = await service.complete(
        attempt.attemptId,
        'workspace',
        'user'
      );
      t.deepEqual(JSON.parse(credential ?? '{}'), {
        type: 'codex_oauth',
        access_token: 'access',
        refresh_token: 'refresh',
      });
    } finally {
      globalThis.fetch = original;
    }
  }
);
