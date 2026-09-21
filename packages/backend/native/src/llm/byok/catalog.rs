use std::collections::BTreeMap;

use llm_adapter::capability::provider_default_capability_upper_bound;
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{ByokCapabilityInput, contract::capability_input};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[napi_derive::napi(object)]
pub struct ByokCatalogModelOutput {
  pub model_id: String,
  pub display_name: String,
  pub recommended: bool,
  pub capabilities: Vec<ByokCapabilityInput>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[napi_derive::napi(object)]
pub struct ByokCatalogProviderOutput {
  pub provider: String,
  pub models: Vec<ByokCatalogModelOutput>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[napi_derive::napi(object)]
pub struct ByokCatalogOutput {
  pub version: String,
  pub providers: Vec<ByokCatalogProviderOutput>,
}

pub fn byok_catalog() -> ByokCatalogOutput {
  let variants = llm_adapter::core::default_model_registry_variants();
  let mut providers = [
    "openai",
    "anthropic",
    "gemini",
    "fal",
    "minimax",
    "kimi",
    "siliconflow",
    "openrouter",
    "codex",
  ]
  .into_iter()
  .map(|provider| (provider, BTreeMap::new()))
  .collect::<BTreeMap<_, BTreeMap<String, ByokCatalogModelOutput>>>();

  for variant in variants {
    let Some(provider) = provider_for_backend(&variant.backend_kind) else {
      continue;
    };
    let Some(capabilities) = provider_default_capability_upper_bound(provider, &variant.raw_model_id) else {
      continue;
    };
    providers
      .entry(provider)
      .or_default()
      .entry(variant.raw_model_id.clone())
      .or_insert_with(|| ByokCatalogModelOutput {
        model_id: variant.raw_model_id.clone(),
        display_name: variant.display_name.unwrap_or_else(|| variant.raw_model_id.clone()),
        recommended: variant
          .capabilities
          .iter()
          .any(|capability| capability.default_for_output_type == Some(true)),
        capabilities: capabilities.into_iter().map(capability_input).collect(),
      });
  }

  for (provider, models) in COMPATIBLE_PROVIDER_MODELS {
    providers.insert(
      provider,
      models
        .iter()
        .map(|model| {
          (
            model.model_id.to_string(),
            ByokCatalogModelOutput {
              model_id: model.model_id.to_string(),
              display_name: model.display_name.to_string(),
              recommended: model.recommended,
              capabilities: model.shape.capabilities(),
            },
          )
        })
        .collect(),
    );
  }

  let providers = providers
    .into_iter()
    .map(|(provider, models)| ByokCatalogProviderOutput {
      provider: provider.to_string(),
      models: models.into_values().collect(),
    })
    .collect::<Vec<_>>();
  let encoded = serde_json::to_vec(&providers).expect("BYOK catalog must serialize");
  let version = Sha256::digest(encoded)
    .iter()
    .take(8)
    .map(|byte| format!("{byte:02x}"))
    .collect();
  ByokCatalogOutput { version, providers }
}

/// Capability shapes the OpenAI-compatible providers expose. They are declared
/// here rather than derived from a provider default because `llm_adapter` only
/// knows upper bounds for the first-party backends.
#[derive(Clone, Copy)]
enum ModelShape {
  Chat,
  ReasoningChat,
  VisionChat,
  Embedding,
  Rerank,
}

impl ModelShape {
  fn capabilities(self) -> Vec<ByokCapabilityInput> {
    let text_chat = |features: &[&str]| ByokCapabilityInput {
      input: vec!["text".to_string()],
      output: ["text", "object", "structured"].map(str::to_string).to_vec(),
      features: features.iter().copied().map(str::to_string).collect(),
      attachment_kinds: Vec::new(),
      attachment_sources: Vec::new(),
    };
    match self {
      Self::Chat => vec![text_chat(&["tool_calling"])],
      Self::ReasoningChat => vec![text_chat(&["tool_calling", "reasoning"])],
      Self::VisionChat => vec![
        text_chat(&["tool_calling"]),
        ByokCapabilityInput {
          input: ["text", "image"].map(str::to_string).to_vec(),
          output: vec!["text".to_string()],
          features: Vec::new(),
          attachment_kinds: vec!["image".to_string()],
          attachment_sources: ["url", "data", "bytes", "file_handle"].map(str::to_string).to_vec(),
        },
      ],
      Self::Embedding => vec![ByokCapabilityInput {
        input: vec!["text".to_string()],
        output: vec!["embedding".to_string()],
        features: Vec::new(),
        attachment_kinds: Vec::new(),
        attachment_sources: Vec::new(),
      }],
      Self::Rerank => vec![ByokCapabilityInput {
        input: vec!["text".to_string()],
        output: vec!["rerank".to_string()],
        features: Vec::new(),
        attachment_kinds: Vec::new(),
        attachment_sources: Vec::new(),
      }],
    }
  }
}

struct CompatibleModel {
  model_id: &'static str,
  display_name: &'static str,
  recommended: bool,
  shape: ModelShape,
}

const fn model(
  model_id: &'static str,
  display_name: &'static str,
  recommended: bool,
  shape: ModelShape,
) -> CompatibleModel {
  CompatibleModel {
    model_id,
    display_name,
    recommended,
    shape,
  }
}

/// Representative models taken from each vendor's own published model list.
/// These providers expose no machine-readable catalogue through this runtime,
/// so the list is an editable starting point — a workspace profile may declare
/// any other model id the provider serves.
const COMPATIBLE_PROVIDER_MODELS: &[(&str, &[CompatibleModel])] = &[
  (
    "minimax",
    &[
      model("MiniMax-M2", "MiniMax M2", true, ModelShape::ReasoningChat),
      model("MiniMax-Text-01", "MiniMax Text 01", false, ModelShape::Chat),
    ],
  ),
  (
    "kimi",
    &[
      model("kimi-k2-0905-preview", "Kimi K2", true, ModelShape::Chat),
      model("kimi-latest", "Kimi Latest", false, ModelShape::VisionChat),
      model("moonshot-v1-128k", "Moonshot v1 128k", false, ModelShape::Chat),
    ],
  ),
  (
    "siliconflow",
    &[
      model("deepseek-ai/DeepSeek-V3", "DeepSeek V3", true, ModelShape::Chat),
      model(
        "deepseek-ai/DeepSeek-R1",
        "DeepSeek R1",
        false,
        ModelShape::ReasoningChat,
      ),
      model(
        "Qwen/Qwen2.5-72B-Instruct",
        "Qwen2.5 72B Instruct",
        false,
        ModelShape::Chat,
      ),
      model("BAAI/bge-m3", "BGE M3", false, ModelShape::Embedding),
      model(
        "BAAI/bge-reranker-v2-m3",
        "BGE Reranker v2 M3",
        false,
        ModelShape::Rerank,
      ),
    ],
  ),
  (
    "openrouter",
    &[
      model("openai/gpt-4o", "OpenAI GPT-4o", true, ModelShape::VisionChat),
      model(
        "anthropic/claude-sonnet-4",
        "Anthropic Claude Sonnet 4",
        false,
        ModelShape::VisionChat,
      ),
      model(
        "google/gemini-2.5-pro",
        "Google Gemini 2.5 Pro",
        false,
        ModelShape::VisionChat,
      ),
      model("deepseek/deepseek-chat", "DeepSeek Chat", false, ModelShape::Chat),
    ],
  ),
  (
    "codex",
    &[
      model("gpt-5-codex", "GPT-5 Codex", true, ModelShape::ReasoningChat),
      model("gpt-5", "GPT-5", false, ModelShape::ReasoningChat),
      model("codex-mini-latest", "Codex Mini", false, ModelShape::Chat),
    ],
  ),
];

fn provider_for_backend(backend: &str) -> Option<&'static str> {
  match backend {
    "openai_responses" => Some("openai"),
    "anthropic" => Some("anthropic"),
    "gemini_api" => Some("gemini"),
    "fal" => Some("fal"),
    _ => None,
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn compatible_providers_publish_their_own_documented_models() {
    let catalog = byok_catalog();
    let models = |provider: &str| {
      catalog
        .providers
        .iter()
        .find(|entry| entry.provider == provider)
        .map(|entry| {
          entry
            .models
            .iter()
            .map(|model| model.model_id.clone())
            .collect::<Vec<_>>()
        })
        .unwrap_or_default()
    };
    let openai = models("openai");
    assert!(!openai.is_empty());
    for provider in ["minimax", "kimi", "siliconflow", "openrouter", "codex"] {
      let compatible = models(provider);
      assert!(!compatible.is_empty(), "{provider} has no catalog models");
      assert_ne!(compatible, openai, "{provider} republishes the OpenAI catalog");
    }
    // Codex resells OpenAI models, so only the third-party providers must be
    // free of OpenAI model ids.
    for provider in ["minimax", "kimi", "siliconflow", "openrouter"] {
      assert!(
        models(provider).iter().all(|model| !openai.contains(model)),
        "{provider} claims OpenAI model ids"
      );
    }
    assert!(models("siliconflow").contains(&"BAAI/bge-m3".to_string()));
    assert!(models("openrouter").iter().all(|model| model.contains('/')));
    assert!(models("codex").contains(&"gpt-5-codex".to_string()));
  }

  #[test]
  fn catalog_contains_explicit_provider_default_declarations() {
    let catalog = byok_catalog();
    assert!(!catalog.version.is_empty());
    for provider in &catalog.providers {
      assert!(
        !provider.models.is_empty(),
        "{} has no catalog models",
        provider.provider
      );
      for model in &provider.models {
        assert!(!model.model_id.is_empty());
        assert!(!model.capabilities.is_empty());
      }
    }
  }
}
