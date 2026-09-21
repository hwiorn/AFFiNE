# AI Provider Profiles and Conversation Export Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-dev` skill (recommended) or this skill's EXECUTE mode. Steps use `- [ ]` syntax for tracking.

**Goal:** Route supported BYOK profiles through vendor-correct adapters and let workspace administrators export only their workspace's AI conversations.
**Architecture:** The Rust native layer validates and routes provider targets; the server persists encrypted profile data and authorizes GraphQL exports; the frontend is a catalog-driven UI/download client.
**Tech Stack:** Rust `llm_adapter`, N-API runtime, NestJS/Prisma/GraphQL, React, AVA/Vitest.
**Spec:** docs/specs/2026-09-15-ai-provider-profiles-and-conversation-export-design.md
**Allium:** docs/requirements/2026-09-15-ai-provider-profiles-and-conversation-export.allium

---

## File map

- Modify: `packages/backend/native/src/llm/byok/contract.rs` and `catalog.rs` — supported vendor contract/catalog.
- Modify: `packages/backend/native/src/llm/route/policy.rs` — provider target policy tests.
- Modify: `Cargo.toml`, `Cargo.lock`, and the maintained `llm_adapter` source/patch — MiniMax backend adapter and capability registration.
- Modify: `packages/backend/server/src/plugins/copilot/byok/types.ts` — GraphQL provider enum mappings.
- Modify: `packages/backend/server/src/plugins/copilot/byok/policy.ts` — fixed endpoint allowlists.
- Modify: BYOK resolver/tests and frontend workspace BYOK settings — catalog rendering and saved profile UI.
- Create: `packages/backend/server/src/plugins/copilot/conversation-export.service.ts` — authorization-scoped serializer.
- Modify: copilot resolver/schema/common GraphQL documents — export query/mutation and download type.
- Create: focused server and frontend tests for provider and export behaviour.

### Task 1: Add provider contracts and OpenAI-compatible routing

- [ ] **Step 1: Write failing Rust contract tests**

```rust
#[test]
fn kimi_profile_accepts_only_the_kimi_chat_completions_endpoint() {
  let profile = validate_definition("kimi", profile("https://api.moonshot.ai/v1", "chat_completions"));
  assert!(profile.is_ok());
  assert!(validate_definition("kimi", profile("https://evil.example/v1", "chat_completions")).is_err());
}
```

- [ ] **Step 2: Run test — must fail**
      Run: `cargo test -p affine_native llm::byok::contract`
      Expected: FAIL because provider name is rejected.

- [ ] **Step 3: Add provider enum/catalog/policy entries**

```rust
const OPENAI_COMPATIBLE_PROVIDERS: &[&str] = &["openai", "kimi", "siliconflow", "openrouter"];
```

- [ ] **Step 4: Run tests — must pass**
      Run: `cargo test -p affine_native llm::byok::contract llm::route::policy`
      Expected: PASS for approved endpoints and rejected endpoint/capability declarations.

- [ ] **Step 5: Commit**
      `git commit -am "feat(ai): add compatible BYOK providers"`

### Task 2: Implement the MiniMax `llm_adapter` backend

- [ ] **Step 1: Write failing adapter fixture tests**

```rust
#[test]
fn minimax_chat_request_uses_vendor_path_and_messages() {
  let request = build_minimax_request(canonical_chat_request());
  assert_eq!(request.url.path(), "/v1/text/chatcompletion_v2");
  assert_eq!(request.body["messages"][0]["role"], "user");
}
```

- [ ] **Step 2: Run test — must fail**
      Run: `cargo test -p llm_adapter minimax`
      Expected: FAIL because no MiniMax backend exists.

- [ ] **Step 3: Add a backend implementing the canonical adapter traits**

```rust
match target.backend_kind.as_str() {
  "minimax" => minimax::dispatch(client, request).await,
  other => dispatch_existing(other, client, request).await,
}
```

- [ ] **Step 4: Run tests — must pass**
      Run: `cargo test -p llm_adapter minimax && cargo test -p affine_native llm::byok`
      Expected: request/response/stream fixtures pass; unsupported capability probes report unavailable.

- [ ] **Step 5: Commit**
      `git commit -am "feat(ai): add minimax adapter"`

### Task 3: Expose provider profiles safely through GraphQL and UI

- [ ] **Step 1: Write failing server and component tests**

```ts
test('catalog contains Kimi but never profile credentials', async t => {
  const result = await queryByokCatalog(owner);
  t.true(result.providers.some(provider => provider.provider === 'kimi'));
  t.false(JSON.stringify(result).includes(apiKey));
});
```

- [ ] **Step 2: Run test — must fail**
      Run: `yarn workspace @affine/server test copilot/byok.spec.ts`
      Expected: FAIL because provider enum/catalog does not expose the new vendors.

- [ ] **Step 3: Update enum mapping, allowlist, generated GraphQL documents, and catalog-driven settings labels**

```ts
export enum ByokProvider {
  kimi = 'kimi',
  siliconflow = 'siliconflow',
  openrouter = 'openrouter',
  minimax = 'minimax',
}
```

- [ ] **Step 4: Run tests — must pass**
      Run: `yarn workspace @affine/server test copilot/byok.spec.ts && yarn workspace @affine/core test workspace-setting/byok`
      Expected: profiles save/probe through approved targets and rendered responses omit credentials.

- [ ] **Step 5: Commit**
      `git commit -am "feat(ai): expose vendor BYOK profiles"`

### Task 4: Add administrator conversation export

- [ ] **Step 1: Write failing authorization/redaction tests**

```ts
test('admin export is workspace-scoped and secret-free', async t => {
  const archive = await exportConversations(admin, workspace.id);
  t.is(archive.sessions.length, 1);
  t.false(JSON.stringify(archive).includes(encryptedApiKey));
  await t.throwsAsync(() => exportConversations(collaborator, workspace.id));
});
```

- [ ] **Step 2: Run test — must fail**
      Run: `yarn workspace @affine/server test copilot/conversation-export.spec.ts`
      Expected: FAIL because no export resolver/service exists.

- [ ] **Step 3: Add role-gated serializer and JSON download mutation/query**

```ts
const role = await this.workspaceUser.get(workspaceId, user.id);
if (role !== WorkspaceRole.Owner && role !== WorkspaceRole.Admin)
  throw new Forbidden();
return this.sessions.list({
  workspaceId,
  withMessages: true,
  userId: undefined,
});
```

- [ ] **Step 4: Run tests — must pass**
      Run: `yarn workspace @affine/server test copilot/conversation-export.spec.ts && yarn workspace @affine/core test ai-conversation-export`
      Expected: authorized JSON downloads contain ordered in-scope messages only.

- [ ] **Step 5: Commit**
      `git commit -am "feat(ai): export workspace conversations for admins"`

### Task 5: Verify provider and Codex credential boundaries

- [ ] **Step 1: Write failing configuration copy test**

```ts
expect(screen.getByText(/OpenAI API key/i)).toBeVisible();
expect(screen.queryByText(/Sign in with ChatGPT/i)).toBeNull();
```

- [ ] **Step 2: Run test — must fail**
      Run: `yarn workspace @affine/core test workspace-setting/byok`
      Expected: FAIL until the settings copy documents the API-key-only boundary.

- [ ] **Step 3: Add API-key-only explanatory copy without OAuth token handling**

```ts
const openAiCredentialHelp =
  'Use an OpenAI API key. ChatGPT and Codex subscriptions are not imported.';
```

- [ ] **Step 4: Run full targeted verification**
      Run: `cargo test -p llm_adapter && cargo test -p affine_native llm && yarn workspace @affine/server test copilot && yarn workspace @affine/core test workspace-setting/byok ai-conversation-export`
      Expected: PASS; no credential is returned by profile/export APIs.

- [ ] **Step 5: Commit**
      `git commit -am "docs(ai): clarify subscription credential boundary"`
