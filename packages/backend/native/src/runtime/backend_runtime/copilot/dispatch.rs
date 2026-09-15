use std::{
  collections::{HashMap, HashSet},
  sync::Arc,
};

use gcp_auth::{CustomServiceAccount, TokenProvider};
use llm_adapter::{
  backend::{BackendError, DefaultHttpClient},
  capability::{AttachmentKind, AttachmentSource},
  core::{CoreContent, ImageInput, ImageRequest},
  router::{ExecutablePreparedRoute, ExecutableProtocol, ExecutableRequest, ExecutableResponse},
  target::{
    BackendCredential, BackendOperation, BackendProtocol, BackendProvider, BackendTargetInput, compile_backend_target,
  },
};
use llm_runtime::{CompiledPlan, CompiledRoute, RuntimeRouteEvent, RuntimeUsage, dispatch_compiled_plan};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{COPILOT_REQUEST_TIMEOUT, RuntimeError, RuntimeResult, context};
use crate::{
  llm::{
    LlmImageRequestContract,
    byok::CredentialEnvelopeKey,
    route::{
      AuthorizedProviderProfile, AuthorizedTargetRef, CatalogSlot, CredentialRef, RouteOperation,
      with_request_requirements,
    },
  },
  runtime::{BackendRuntimeConfig, CopilotManagedProfileConfig},
};

#[derive(Serialize)]
#[serde(rename_all = "snake_case", tag = "type")]
pub(super) enum ProductEvent {
  RouteSelected { route: RouteIdentity },
  RouteFailed { route: RouteIdentity, error_kind: String },
  Usage { route: RouteIdentity, usage: ProductUsage },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RouteIdentity {
  profile_id: String,
  source: &'static str,
  provider: String,
  model: String,
}

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum ProductUsage {
  Tokens(llm_adapter::core::CoreUsage),
  Image(llm_adapter::core::ImageUsage),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CopilotExecutionResult {
  events: Vec<ProductEvent>,
  result: serde_json::Value,
}

pub(super) struct CompiledExecution {
  pub(super) plan: CompiledPlan,
  identities: HashMap<String, RouteIdentity>,
}

impl CompiledExecution {
  pub(super) fn project(&self, event: RuntimeRouteEvent) -> RuntimeResult<ProductEvent> {
    project_event(event, &self.identities)
  }
}

pub(super) fn request_and_slot(
  slot: CatalogSlot,
  request: serde_json::Value,
) -> RuntimeResult<(CatalogSlot, ExecutableRequest)> {
  let executable = match slot.operation {
    RouteOperation::Chat => ExecutableRequest::Chat(parse_request(request)?),
    RouteOperation::Structured | RouteOperation::Transcription => {
      ExecutableRequest::Structured(parse_request(request)?)
    }
    RouteOperation::Embedding => ExecutableRequest::Embedding(parse_request(request)?),
    RouteOperation::Rerank => ExecutableRequest::Rerank(parse_request(request)?),
    RouteOperation::Image => {
      let request = parse_request::<LlmImageRequestContract>(request)?;
      ExecutableRequest::Image(Box::new(
        request
          .try_into()
          .map_err(|error: napi::Error| RuntimeError::invalid_input(error.reason.clone()))?,
      ))
    }
  };
  let (needs_tools, attachment_kinds, attachment_sources) = request_requirements(&executable);
  Ok((
    with_request_requirements(slot, needs_tools, attachment_kinds, attachment_sources),
    executable,
  ))
}

pub(super) fn execute(
  config: Arc<BackendRuntimeConfig>,
  slot: CatalogSlot,
  request: ExecutableRequest,
  profiles: Vec<AuthorizedProviderProfile>,
  candidates: Vec<AuthorizedTargetRef>,
  managed_credentials: HashMap<String, Zeroizing<String>>,
) -> RuntimeResult<CopilotExecutionResult> {
  let execution = compile_execution(&config, slot, request, &profiles, &candidates, &managed_credentials)?;
  let mut runtime_events = Vec::new();
  let response = dispatch_compiled_plan(&DefaultHttpClient::default(), &execution.plan, |event| {
    runtime_events.push(event)
  })
  .map_err(|error| RuntimeError::invalid_state(error.to_string()))?;
  let events = runtime_events
    .into_iter()
    .map(|event| execution.project(event))
    .collect::<RuntimeResult<Vec<_>>>()?;
  Ok(CopilotExecutionResult {
    events,
    result: response_value(response)?,
  })
}

pub(super) fn execute_embeddings(
  config: Arc<BackendRuntimeConfig>,
  slot: CatalogSlot,
  request: ExecutableRequest,
  profiles: Vec<AuthorizedProviderProfile>,
  candidates: Vec<AuthorizedTargetRef>,
  managed_credentials: HashMap<String, Zeroizing<String>>,
) -> RuntimeResult<Vec<Vec<f32>>> {
  let output = execute(config, slot, request, profiles, candidates, managed_credentials)?;
  let response: llm_adapter::core::EmbeddingResponse = serde_json::from_value(output.result)
    .map_err(|error| RuntimeError::json("decode embedding response failed", error))?;
  response
    .embeddings
    .into_iter()
    .map(|vector| {
      if vector.len() != 1024 || vector.iter().any(|value| !value.is_finite()) {
        return Err(RuntimeError::invalid_state("invalid_embedding_vector"));
      }
      Ok(vector.into_iter().map(|value| value as f32).collect())
    })
    .collect()
}

pub(super) fn compile_execution(
  config: &BackendRuntimeConfig,
  slot: CatalogSlot,
  request: ExecutableRequest,
  profiles: &[AuthorizedProviderProfile],
  candidates: &[AuthorizedTargetRef],
  managed_credentials: &HashMap<String, Zeroizing<String>>,
) -> RuntimeResult<CompiledExecution> {
  let key = CredentialEnvelopeKey::derive(config.private_key.as_bytes())
    .map_err(|_| RuntimeError::invalid_state("credential_unavailable"))?;
  let mut identities = HashMap::new();
  let mut routes = Vec::with_capacity(candidates.len());
  for candidate in candidates {
    let profile = profiles
      .get(candidate.profile_index)
      .ok_or_else(|| RuntimeError::invalid_state("invalid authorized route profile"))?;
    let model = profile
      .models
      .get(candidate.model_index)
      .ok_or_else(|| RuntimeError::invalid_state("invalid authorized route model"))?;
    let credential = resolve_credential(&key, profile, managed_credentials)?;
    let mut target = compile_backend_target(BackendTargetInput {
      provider: provider(&profile.provider)?,
      operation: operation(slot.operation),
      endpoint: profile.endpoint.clone(),
      openai_dialect: profile.openai_dialect,
      model: model.model_id.clone(),
      credential: BackendCredential::new(credential.access_token),
      timeout_ms: Some(COPILOT_REQUEST_TIMEOUT.as_millis() as u64),
      egress_policy: profile.egress_policy,
    })
    .map_err(|error| RuntimeError::invalid_state(error.to_string()))?;
    if let Some(account_id) = credential.account_id {
      target
        .config
        .headers
        .insert("ChatGPT-Account-Id".to_string(), account_id);
    }
    let route_id = Uuid::new_v4().to_string();
    identities.insert(
      route_id.clone(),
      RouteIdentity {
        profile_id: profile.profile_id.clone(),
        source: match profile.source {
          crate::llm::route::ProfileSource::Server => "server",
          crate::llm::route::ProfileSource::Local => "local",
          crate::llm::route::ProfileSource::Managed => "affine_cloud",
        },
        provider: profile.provider.clone(),
        model: target.model.clone(),
      },
    );
    let protocol = protocol(target.protocol);
    let route = ExecutablePreparedRoute::new(protocol, target.model, target.config, request.clone())
      .map_err(|error| RuntimeError::invalid_input(error.to_string()))?;
    routes.push(CompiledRoute::new(route_id, route));
  }
  Ok(CompiledExecution {
    plan: CompiledPlan::new(routes).map_err(|error| RuntimeError::invalid_state(error.to_string()))?,
    identities,
  })
}

fn parse_request<T: serde::de::DeserializeOwned>(value: serde_json::Value) -> RuntimeResult<T> {
  serde_json::from_value(value).map_err(|error| RuntimeError::json("invalid copilot execution request", error))
}

fn request_requirements(request: &ExecutableRequest) -> (bool, Vec<AttachmentKind>, Vec<AttachmentSource>) {
  let mut kinds = HashSet::new();
  let mut sources = HashSet::new();
  let needs_tools = match request {
    ExecutableRequest::Chat(request) => {
      collect_message_attachments(&request.messages, &mut kinds, &mut sources);
      !request.tools.is_empty()
    }
    ExecutableRequest::Structured(request) => {
      collect_message_attachments(&request.messages, &mut kinds, &mut sources);
      false
    }
    ExecutableRequest::Image(request) => {
      if let ImageRequest::Edit(request) = request.as_ref() {
        kinds.insert(AttachmentKind::Image);
        for image in &request.images {
          sources.insert(match image {
            ImageInput::Url { .. } => AttachmentSource::Url,
            ImageInput::Data { .. } => AttachmentSource::Data,
            ImageInput::Bytes { .. } => AttachmentSource::Bytes,
          });
        }
      }
      false
    }
    ExecutableRequest::Embedding(_) | ExecutableRequest::Rerank(_) => false,
  };
  (needs_tools, kinds.into_iter().collect(), sources.into_iter().collect())
}

fn collect_message_attachments(
  messages: &[llm_adapter::core::CoreMessage],
  kinds: &mut HashSet<AttachmentKind>,
  sources: &mut HashSet<AttachmentSource>,
) {
  for content in messages.iter().flat_map(|message| &message.content) {
    let source = match content {
      CoreContent::Image { source } => {
        kinds.insert(AttachmentKind::Image);
        source
      }
      CoreContent::Audio { source } => {
        kinds.insert(AttachmentKind::Audio);
        source
      }
      CoreContent::File { source } => {
        kinds.insert(AttachmentKind::File);
        source
      }
      _ => continue,
    };
    let source_kind = if source.get("url").is_some() {
      AttachmentSource::Url
    } else if source.get("data").is_some() || source.get("data_base64").is_some() {
      AttachmentSource::Data
    } else if source.get("bytes").is_some() {
      AttachmentSource::Bytes
    } else {
      AttachmentSource::FileHandle
    };
    sources.insert(source_kind);
  }
}

struct ResolvedCredential {
  access_token: String,
  account_id: Option<String>,
}

#[derive(Deserialize)]
struct CodexOAuthCredential {
  #[serde(rename = "type")]
  credential_type: String,
  access_token: String,
  #[allow(dead_code)]
  refresh_token: String,
}

fn resolve_credential(
  key: &CredentialEnvelopeKey,
  profile: &AuthorizedProviderProfile,
  managed_credentials: &HashMap<String, Zeroizing<String>>,
) -> RuntimeResult<ResolvedCredential> {
  match &profile.credential_ref {
    CredentialRef::Envelope { encrypted, aad } => key
      .decrypt(encrypted, aad)
      .map_err(|_| RuntimeError::invalid_state("credential_unavailable"))
      .and_then(|credential| {
        String::from_utf8(credential.expose().to_vec())
          .map_err(|_| RuntimeError::invalid_state("credential_unavailable"))
      })
      .and_then(|credential| resolve_profile_credential(&profile.provider, credential)),
    CredentialRef::Managed { profile_id } => managed_credentials
      .get(profile_id)
      .map(|credential| ResolvedCredential {
        access_token: credential.as_str().to_string(),
        account_id: None,
      })
      .ok_or_else(|| RuntimeError::invalid_state("managed copilot credential unavailable")),
  }
}

fn resolve_profile_credential(provider: &str, credential: String) -> RuntimeResult<ResolvedCredential> {
  if provider != "codex" {
    return Ok(ResolvedCredential {
      access_token: credential,
      account_id: None,
    });
  }
  let credential: CodexOAuthCredential =
    serde_json::from_str(&credential).map_err(|_| RuntimeError::invalid_state("codex_credential_unavailable"))?;
  if credential.credential_type != "codex_oauth" || credential.access_token.trim().is_empty() {
    return Err(RuntimeError::invalid_state("codex_credential_unavailable"));
  }
  let access_token = refresh_codex_access_token_if_needed(credential)?;
  let account_id =
    jwt_claim(&access_token, "chatgpt_account_id").or_else(|| jwt_claim(&access_token, "https://api.openai.com/auth"));
  Ok(ResolvedCredential {
    access_token,
    account_id,
  })
}

fn refresh_codex_access_token_if_needed(credential: CodexOAuthCredential) -> RuntimeResult<String> {
  let expires_at = jwt_expiry(&credential.access_token);
  if expires_at.is_some_and(|expires_at| expires_at > chrono::Utc::now().timestamp() + 60) {
    return Ok(credential.access_token);
  }
  #[derive(Deserialize)]
  struct RefreshResponse {
    access_token: String,
  }
  let response = reqwest::blocking::Client::new()
    .post("https://auth.openai.com/oauth/token")
    .form(&[
      ("grant_type", "refresh_token"),
      ("refresh_token", credential.refresh_token.as_str()),
      ("client_id", "app_EMoamEEZ73f0CkXaXp7hrann"),
    ])
    .send()
    .map_err(|_| RuntimeError::invalid_state("codex_credential_refresh_failed"))?;
  if !response.status().is_success() {
    return Err(RuntimeError::invalid_state("codex_credential_refresh_failed"));
  }
  response
    .json::<RefreshResponse>()
    .map(|response| response.access_token)
    .map_err(|_| RuntimeError::invalid_state("codex_credential_refresh_failed"))
}

fn jwt_claim(token: &str, name: &str) -> Option<String> {
  use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
  let payload = token.split('.').nth(1)?;
  let value: serde_json::Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
  let claim = value.get(name)?;
  claim
    .as_str()
    .map(str::to_string)
    .or_else(|| claim.get("chatgpt_account_id")?.as_str().map(str::to_string))
}

fn jwt_expiry(token: &str) -> Option<i64> {
  use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
  let payload = token.split('.').nth(1)?;
  let value: serde_json::Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
  value.get("exp")?.as_i64()
}

pub(super) async fn managed_credential(
  profile: &CopilotManagedProfileConfig,
  token_provider: Option<Arc<dyn TokenProvider>>,
) -> RuntimeResult<String> {
  if matches!(profile.provider.as_str(), "geminiVertex" | "anthropicVertex") {
    return token_provider
      .ok_or_else(|| RuntimeError::invalid_state("managed Vertex credential unavailable"))?
      .token(&["https://www.googleapis.com/auth/cloud-platform"])
      .await
      .map(|token| token.as_str().to_string())
      .map_err(|_| RuntimeError::invalid_state("managed Vertex credential unavailable"));
  }
  let field = if profile.provider == "cloudflareWorkersAi" {
    "apiToken"
  } else {
    "apiKey"
  };
  Ok(context::required_config_text(profile, field)?.to_string())
}

pub(super) async fn create_vertex_token_provider(
  profile: &CopilotManagedProfileConfig,
) -> RuntimeResult<Arc<dyn TokenProvider>> {
  if let Some(credentials) = profile.config.pointer("/googleAuthOptions/credentials") {
    let project = context::required_config_text(profile, "project")?.to_string();
    let mut credentials = credentials.clone();
    let object = credentials
      .as_object_mut()
      .ok_or_else(|| RuntimeError::invalid_state("managed Vertex credentials must be an object"))?;
    object
      .entry("type")
      .or_insert_with(|| serde_json::Value::String("service_account".to_string()));
    object
      .entry("project_id")
      .or_insert_with(|| serde_json::Value::String(project));
    object
      .entry("token_uri")
      .or_insert_with(|| serde_json::Value::String("https://oauth2.googleapis.com/token".to_string()));
    let json = serde_json::to_string(&credentials)
      .map_err(|error| RuntimeError::json("serialize managed Vertex credentials failed", error))?;
    return CustomServiceAccount::from_json(&json)
      .map(|provider| Arc::new(provider) as Arc<dyn TokenProvider>)
      .map_err(|_| RuntimeError::invalid_state("managed Vertex credential unavailable"));
  }
  gcp_auth::provider()
    .await
    .map_err(|_| RuntimeError::invalid_state("managed Vertex credential unavailable"))
}

pub(in crate::runtime::backend_runtime) fn provider(value: &str) -> RuntimeResult<BackendProvider> {
  match value {
    // These providers expose OpenAI-compatible APIs. Their endpoint and
    // dialect have already been constrained by the BYOK contract.
    "openai" | "minimax" | "kimi" | "siliconflow" | "openrouter" | "codex" => Ok(BackendProvider::OpenAi),
    "anthropic" => Ok(BackendProvider::Anthropic),
    "anthropicVertex" => Ok(BackendProvider::AnthropicVertex),
    "gemini" => Ok(BackendProvider::Gemini),
    "geminiVertex" => Ok(BackendProvider::GeminiVertex),
    "cloudflareWorkersAi" => Ok(BackendProvider::CloudflareWorkersAi),
    "fal" => Ok(BackendProvider::Fal),
    _ => Err(RuntimeError::invalid_state("unsupported copilot provider")),
  }
}

fn operation(value: RouteOperation) -> BackendOperation {
  match value {
    RouteOperation::Chat => BackendOperation::Chat,
    RouteOperation::Structured | RouteOperation::Transcription => BackendOperation::Structured,
    RouteOperation::Embedding => BackendOperation::Embedding,
    RouteOperation::Rerank => BackendOperation::Rerank,
    RouteOperation::Image => BackendOperation::Image,
  }
}

pub(in crate::runtime::backend_runtime) fn protocol(value: BackendProtocol) -> ExecutableProtocol {
  match value {
    BackendProtocol::Chat(value) => ExecutableProtocol::Chat(value),
    BackendProtocol::Structured(value) => ExecutableProtocol::Structured(value),
    BackendProtocol::Embedding(value) => ExecutableProtocol::Embedding(value),
    BackendProtocol::Rerank(value) => ExecutableProtocol::Rerank(value),
    BackendProtocol::Image(value) => ExecutableProtocol::Image(value),
  }
}

fn project_event(event: RuntimeRouteEvent, identities: &HashMap<String, RouteIdentity>) -> RuntimeResult<ProductEvent> {
  match event {
    RuntimeRouteEvent::Selected { route_id } => Ok(ProductEvent::RouteSelected {
      route: identity(identities, &route_id)?,
    }),
    RuntimeRouteEvent::Failed { route_id, error_kind } => Ok(ProductEvent::RouteFailed {
      route: identity(identities, &route_id)?,
      error_kind,
    }),
    RuntimeRouteEvent::Usage { route_id, usage } => Ok(ProductEvent::Usage {
      route: identity(identities, &route_id)?,
      usage: match usage {
        RuntimeUsage::Tokens(usage) => ProductUsage::Tokens(usage),
        RuntimeUsage::Image(usage) => ProductUsage::Image(usage),
      },
    }),
  }
}

fn identity(identities: &HashMap<String, RouteIdentity>, route_id: &str) -> RuntimeResult<RouteIdentity> {
  identities
    .get(route_id)
    .cloned()
    .ok_or_else(|| RuntimeError::invalid_state("runtime emitted an unknown route id"))
}

fn response_value(response: ExecutableResponse) -> RuntimeResult<serde_json::Value> {
  match response {
    ExecutableResponse::Chat(response) => serialize_response(response),
    ExecutableResponse::Structured(response) => serialize_response(response),
    ExecutableResponse::Embedding(response) => serialize_response(response),
    ExecutableResponse::Rerank(response) => serialize_response(response),
    ExecutableResponse::Image(response) => serialize_response(response),
  }
}

fn serialize_response(value: impl Serialize) -> RuntimeResult<serde_json::Value> {
  serde_json::to_value(value).map_err(|error| RuntimeError::json("serialize copilot response failed", error))
}

impl From<BackendError> for RuntimeError {
  fn from(error: BackendError) -> Self {
    RuntimeError::invalid_state(error.to_string())
  }
}

#[cfg(test)]
mod tests {
  use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
  use serde_json::json;

  use super::*;
  use crate::llm::route::slot;

  #[test]
  fn reads_codex_account_and_expiry_from_jwt_payload() {
    let payload =
      URL_SAFE_NO_PAD.encode(br#"{"exp":4102444800,"https://api.openai.com/auth":{"chatgpt_account_id":"acct_123"}}"#);
    let token = format!("header.{payload}.signature");
    assert_eq!(jwt_expiry(&token), Some(4_102_444_800));
    assert_eq!(
      jwt_claim(&token, "https://api.openai.com/auth"),
      Some("acct_123".to_string())
    );
  }

  #[test]
  fn image_dispatch_accepts_napi_request_contract() {
    let (_, request) = request_and_slot(
      slot("action.image.filter.pixel").unwrap(),
      json!({
        "model": "gpt-image-1",
        "prompt": "apply pixel filter",
        "operation": "edit",
        "images": [{
          "kind": "data",
          "dataBase64": "aW1n",
          "mediaType": "image/png",
          "fileName": "in.png"
        }],
        "options": {
          "outputFormat": "webp",
          "outputCompression": 80
        },
        "providerOptions": {
          "provider": "openai",
          "options": {
            "input_fidelity": "high"
          }
        }
      }),
    )
    .unwrap();

    let ExecutableRequest::Image(request) = request else {
      panic!("image slot produced a non-image request");
    };
    assert!(request.is_edit());
    assert_eq!(request.images()[0].media_type(), Some("image/png"));
  }

  #[test]
  fn maps_official_openai_compatible_byok_providers_to_openai_transport() {
    for provider_name in ["minimax", "kimi", "siliconflow", "openrouter", "codex"] {
      assert!(matches!(provider(provider_name), Ok(BackendProvider::OpenAi)));
    }
  }
}
