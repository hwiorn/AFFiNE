import { ByokProvider } from '@affine/graphql';
import { describe, expect, test } from 'vitest';

import { officialOpenAiCompatibleEndpoints, providerLabels } from './metadata';

describe('official OpenAI-compatible BYOK providers', () => {
  test('exposes a label and fixed HTTPS endpoint for each provider', () => {
    for (const provider of [
      ByokProvider.minimax,
      ByokProvider.kimi,
      ByokProvider.siliconflow,
      ByokProvider.openrouter,
      ByokProvider.codex,
    ]) {
      expect(providerLabels[provider]).toBeTruthy();
      expect(officialOpenAiCompatibleEndpoints[provider]).toMatch(
        /^https:\/\//
      );
    }
  });

  test('uses SiliconFlow’s public OpenAI-compatible endpoint by default', () => {
    expect(officialOpenAiCompatibleEndpoints[ByokProvider.siliconflow]).toBe(
      'https://api.siliconflow.com/v1'
    );
  });
});
