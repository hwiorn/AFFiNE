# Codex Device Authentication Implementation Plan

**Goal:** Let workspace AI administrators connect a Codex subscription through the device-code flow and use it as a refreshable OpenAI-compatible BYOK profile.
**Architecture:** A server-side device-auth service owns one-time state, polling, token exchange, refresh, and encrypted persistence. GraphQL exposes only device-code state and non-secret connection status. The workspace AI settings render code, verification URL, completion state, and disconnect action.
**Tech Stack:** NestJS, Prisma/credential envelope, GraphQL, React, AVA/Vitest.
**Spec:** docs/specs/2026-09-15-ai-provider-profiles-and-conversation-export-design.md
**Allium:** docs/requirements/2026-09-15-ai-provider-profiles-and-conversation-export.allium

## Tasks

1. Add failing service tests for user-code initiation, pending/authorized/error polling, expiry, and token redaction.
2. Add a persisted encrypted Codex credential record plus profile lifecycle service; refresh access credentials before native dispatch.
3. Add administrator-only GraphQL start, status, complete, and disconnect operations.
4. Generate GraphQL documents and implement a device-code connection panel in workspace AI settings.
5. Add frontend behavior tests, server authorization tests, and native routing tests.
