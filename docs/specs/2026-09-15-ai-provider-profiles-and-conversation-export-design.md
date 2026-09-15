# AI Provider Profiles and Conversation Export Design

## Scope

Add first-class BYOK profiles for Kimi, SiliconFlow, and OpenRouter; add a MiniMax backend adapter through `llm_adapter`; and allow workspace owners/admins to export AI conversations they are authorized to administer. Codex/ChatGPT subscription credentials are explicitly not imported, stored, or replayed.

## Architecture decision

**Problem:** We need provider-specific LLM routing and auditable conversation export without weakening credential boundaries or treating a vendor's interactive subscription as an API credential.

**Pattern:** ports and adapters. Rust owns provider protocol/capability behaviour; Node GraphQL owns profile persistence and authorization; the React settings view renders the server catalog. A serializer-only conversation-export service reads existing session models after a role check.

```text
BYOK settings UI -> GraphQL profile API -> native runtime profile contract
                                           -> llm_adapter backend target
Admin export UI -> GraphQL export query -> CopilotSessionModel -> JSON/NDJSON download
```

## Provider model

Kimi, SiliconFlow, and OpenRouter use the existing OpenAI Chat Completions dialect with fixed public HTTPS base URLs. Their profile names are separate providers so endpoint allowlists, display copy, and model defaults are not ambiguously labelled “OpenAI custom endpoint.” OpenRouter model IDs remain provider-qualified and its catalog is fetched/probed rather than hard-coding a volatile model list.

MiniMax is added as a dedicated `llm_adapter` backend because its documented endpoint and message schema differ from the OpenAI-compatible contract. Its adapter converts the canonical request/stream/result contract, advertises only verified capabilities, and treats unsupported tools/structured output as unavailable rather than silently degrading.

Provider API keys continue to use the existing encrypted BYOK envelope. Server-side egress policy permits only each provider's fixed HTTPS endpoint. A user may still create arbitrary OpenAI-compatible profiles only when the existing custom-endpoint policy permits it.

## Codex device-code connection

Codex uses the device-code flow implemented by Codex CLI and compatible open-source tools. An administrator starts a connection; AFFiNE returns the verification URL and one-time user code, polls only the device authorization endpoint, exchanges the resulting authorization code using its returned verifier, and encrypts the refreshable credential. The UI never asks for a ChatGPT password, never displays access or refresh tokens, and deletes the local encrypted credential when disconnected. The connection remains an OpenAI-compatible BYOK profile for routing, but refresh occurs before use so expired access tokens are not persisted as a permanent API key.

## Conversation export

An owner or admin requests a workspace-bounded export. The server verifies the active workspace role, selects only non-deleted sessions in that workspace, includes messages in timestamp order, and emits a versioned JSON archive/response with timestamps, title, prompt metadata, attachments/stream-object metadata, and message content. The endpoint never returns BYOK credentials, local leases, internal encryption envelopes, or conversations outside the requested workspace. Collaborators/external users receive the normal authorization failure.

## Testing

Rust tests cover provider contracts, endpoint validation, routing and MiniMax response normalization. Server tests cover enum/catalog exposure, encrypted credential handling, authorization and redaction of conversation export. Frontend tests cover provider selection and admin-only export affordance.

## Known assumptions

The provider capability surface will start conservatively: chat/streaming is supported where vendor docs confirm it; tools, image, embeddings, and structured output require per-provider probes. Download encoding is JSON first; archive packaging is unnecessary until attached binary payload export is requested.
