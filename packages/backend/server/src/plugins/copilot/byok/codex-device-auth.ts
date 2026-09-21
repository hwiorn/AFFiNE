import { randomUUID } from 'node:crypto';

import { BadRequestException, Injectable } from '@nestjs/common';

const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const AUTH_ORIGIN = 'https://auth.openai.com';
const VERIFICATION_URL = 'https://auth.openai.com/codex/device';

type PendingAttempt = {
  workspaceId: string;
  userId: string;
  deviceAuthId: string;
  userCode: string;
  expiresAt: number;
};

/**
 * Implements the public Codex CLI device authorization protocol. Pending
 * attempts are deliberately short-lived and contain no OAuth credentials.
 */
@Injectable()
export class CodexDeviceAuthService {
  private readonly attempts = new Map<string, PendingAttempt>();

  async start(workspaceId: string, userId: string) {
    const response = await fetch(
      `${AUTH_ORIGIN}/api/accounts/deviceauth/usercode`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: CLIENT_ID }),
      }
    );
    if (!response.ok)
      throw new BadRequestException('codex_device_code_unavailable');
    const body = (await response.json()) as {
      device_auth_id?: string;
      user_code?: string;
      interval?: number;
    };
    if (!body.device_auth_id || !body.user_code) {
      throw new BadRequestException('codex_device_code_unavailable');
    }
    const attemptId = randomUUID();
    const expiresAt = Date.now() + 15 * 60 * 1000;
    this.attempts.set(attemptId, {
      workspaceId,
      userId,
      deviceAuthId: body.device_auth_id,
      userCode: body.user_code,
      expiresAt,
    });
    return {
      attemptId,
      userCode: body.user_code,
      verificationUri: VERIFICATION_URL,
      intervalSeconds: Math.max(body.interval ?? 5, 1),
      expiresAt: new Date(expiresAt),
    };
  }

  async complete(attemptId: string, workspaceId: string, userId: string) {
    const attempt = this.attempts.get(attemptId);
    if (
      !attempt ||
      attempt.workspaceId !== workspaceId ||
      attempt.userId !== userId ||
      attempt.expiresAt <= Date.now()
    ) {
      this.attempts.delete(attemptId);
      throw new BadRequestException('codex_device_code_expired');
    }
    const device = await fetch(`${AUTH_ORIGIN}/api/accounts/deviceauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_auth_id: attempt.deviceAuthId,
        user_code: attempt.userCode,
      }),
    });
    if (device.status === 403 || device.status === 404) return null;
    if (!device.ok) throw new BadRequestException('codex_device_code_failed');
    const deviceBody = (await device.json()) as {
      authorization_code?: string;
      code_verifier?: string;
    };
    if (!deviceBody.authorization_code || !deviceBody.code_verifier) {
      throw new BadRequestException('codex_device_code_failed');
    }
    const token = await fetch(`${AUTH_ORIGIN}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: deviceBody.authorization_code,
        redirect_uri: `${AUTH_ORIGIN}/deviceauth/callback`,
        client_id: CLIENT_ID,
        code_verifier: deviceBody.code_verifier,
      }),
    });
    if (!token.ok) throw new BadRequestException('codex_token_exchange_failed');
    const credential = (await token.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      id_token?: string;
    };
    if (!credential.access_token || !credential.refresh_token) {
      throw new BadRequestException('codex_token_exchange_failed');
    }
    this.attempts.delete(attemptId);
    return JSON.stringify({ type: 'codex_oauth', ...credential });
  }
}
