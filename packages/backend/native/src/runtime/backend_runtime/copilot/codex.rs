use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

use super::{RuntimeError, RuntimeResult};
use crate::{
  llm::{
    byok::{CredentialEnvelopeKey, SensitiveCredential},
    route::{AuthorizedProviderProfile, AuthorizedTargetRef, CredentialRef, ProfileSource},
  },
  runtime::BackendRuntimeConfig,
};

pub(super) const PROVIDER: &str = "codex";
const CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
const ORIGINATOR: &str = "codex_cli_rs";
const TOKEN_ENDPOINT: &str = "https://auth.openai.com/oauth/token";
const REQUEST_TIMEOUT_MS: u32 = 10_000;
const MAX_TOKEN_BODY: u32 = 64 * 1024;
/// Refresh slightly ahead of expiry so a long request never races the clock.
const EXPIRY_SKEW_SECONDS: i64 = 60;

/// The credential envelope written by the Codex device authorization flow.
/// Unknown fields are preserved so a refresh never drops data the server did
/// not author.
#[derive(Deserialize, Serialize)]
pub(super) struct CodexOAuthCredential {
  #[serde(rename = "type")]
  credential_type: String,
  access_token: String,
  refresh_token: String,
  #[serde(flatten)]
  extra: BTreeMap<String, serde_json::Value>,
}

impl CodexOAuthCredential {
  pub(super) fn access_token(&self) -> &str {
    &self.access_token
  }
}

#[derive(Deserialize)]
struct RefreshResponse {
  access_token: String,
  refresh_token: Option<String>,
}

pub(super) fn parse(credential: &str) -> RuntimeResult<CodexOAuthCredential> {
  let credential: CodexOAuthCredential =
    serde_json::from_str(credential).map_err(|_| RuntimeError::invalid_state("codex_credential_unavailable"))?;
  if credential.credential_type != "codex_oauth" || credential.access_token.trim().is_empty() {
    return Err(RuntimeError::invalid_state("codex_credential_unavailable"));
  }
  Ok(credential)
}

fn needs_refresh(access_token: &str, now: i64) -> bool {
  jwt_expiry(access_token).is_none_or(|expires_at| expires_at <= now + EXPIRY_SKEW_SECONDS)
}

/// Applies a token response to the stored credential. The OAuth server rotates
/// refresh tokens, so a rotated value must replace the stored one or the
/// profile becomes unrefreshable once the old token is retired.
fn apply_refreshed(credential: &mut CodexOAuthCredential, refreshed: RefreshResponse) {
  credential.access_token = refreshed.access_token;
  if let Some(refresh_token) = refreshed
    .refresh_token
    .filter(|refresh_token| !refresh_token.trim().is_empty())
  {
    credential.refresh_token = refresh_token;
  }
}

/// Refreshes every Codex credential the route actually selected, persists the
/// rotated envelope, and rewrites the in-memory profile so this request uses
/// the fresh access token.
pub(super) async fn refresh_selected_credentials(
  pool: &PgPool,
  config: &BackendRuntimeConfig,
  profiles: &mut [AuthorizedProviderProfile],
  candidates: &[AuthorizedTargetRef],
) -> RuntimeResult<()> {
  let mut selected = candidates
    .iter()
    .map(|candidate| candidate.profile_index)
    .filter(|index| profiles.get(*index).is_some_and(|profile| profile.provider == PROVIDER))
    .collect::<Vec<_>>();
  selected.sort_unstable();
  selected.dedup();
  if selected.is_empty() {
    return Ok(());
  }
  let key = CredentialEnvelopeKey::derive(config.private_key.as_bytes())
    .map_err(|_| RuntimeError::invalid_state("credential_unavailable"))?;
  let now = chrono::Utc::now().timestamp();
  for index in selected {
    let profile = profiles
      .get_mut(index)
      .ok_or_else(|| RuntimeError::invalid_state("invalid authorized route profile"))?;
    let CredentialRef::Envelope { encrypted, aad } = &profile.credential_ref else {
      continue;
    };
    let (encrypted, aad) = (encrypted.clone(), aad.clone());
    let plaintext = key
      .decrypt(&encrypted, &aad)
      .map_err(|_| RuntimeError::invalid_state("credential_unavailable"))?;
    let plaintext = String::from_utf8(plaintext.expose().to_vec())
      .map_err(|_| RuntimeError::invalid_state("credential_unavailable"))?;
    let mut credential = parse(&plaintext)?;
    if !needs_refresh(&credential.access_token, now) {
      continue;
    }
    let refreshed = request_refresh(&credential.refresh_token).await?;
    apply_refreshed(&mut credential, refreshed);
    let serialized = serde_json::to_string(&credential)
      .map_err(|error| RuntimeError::json("serialize refreshed Codex credential failed", error))?;
    let resealed = key
      .encrypt(&SensitiveCredential::new(serialized.into_bytes()), &aad)
      .map_err(|_| RuntimeError::invalid_state("credential_unavailable"))?;
    if profile.source == ProfileSource::Server {
      persist(pool, &profile.profile_id, &encrypted, &resealed).await?;
    }
    profile.credential_ref = CredentialRef::Envelope {
      encrypted: resealed,
      aad,
    };
  }
  Ok(())
}

/// Compare-and-swap on the ciphertext the refresh was derived from, so a
/// concurrent profile edit is never clobbered by a stale rotation.
async fn persist(pool: &PgPool, profile_id: &str, previous: &str, resealed: &str) -> RuntimeResult<()> {
  sqlx::query(
    r#"
    UPDATE ai_workspace_byok_configs
    SET encrypted_api_key = $3, updated_at = CURRENT_TIMESTAMP
    WHERE id = $1 AND encrypted_api_key = $2
    "#,
  )
  .bind(profile_id)
  .bind(previous)
  .bind(resealed)
  .execute(pool)
  .await
  .map_err(|error| RuntimeError::database("persist refreshed Codex credential failed", error))?;
  Ok(())
}

async fn request_refresh(refresh_token: &str) -> RuntimeResult<RefreshResponse> {
  let body = url::form_urlencoded::Serializer::new(String::new())
    .append_pair("grant_type", "refresh_token")
    .append_pair("refresh_token", refresh_token)
    .append_pair("client_id", CLIENT_ID)
    .finish()
    .into_bytes();
  let request = safefetch::SafeFetchRequest {
    url: TOKEN_ENDPOINT.to_string(),
    method: Some(safefetch::SafeFetchMethod::Post),
    headers: Some(HashMap::from([
      ("Accept".to_string(), "application/json".to_string()),
      ("User-Agent".to_string(), "AFFiNE-Server".to_string()),
      (
        "Content-Type".to_string(),
        "application/x-www-form-urlencoded".to_string(),
      ),
    ])),
    body: Some(body),
    timeout_ms: Some(REQUEST_TIMEOUT_MS),
    max_redirects: Some(0),
    max_bytes: Some(MAX_TOKEN_BODY),
    allowed_headers: Some(vec![
      "accept".to_string(),
      "content-type".to_string(),
      "user-agent".to_string(),
    ]),
    allowed_hosts: None,
    allow_http: Some(false),
    allow_private_target_origin: Some(false),
    ech_config_list: None,
  };
  let response = tokio::task::spawn_blocking(move || safefetch::safe_fetch(&request))
    .await
    .map_err(|_| RuntimeError::invalid_state("codex_credential_refresh_failed"))?
    .map_err(|_| RuntimeError::invalid_state("codex_credential_refresh_failed"))?;
  if !(200..300).contains(&response.status) {
    return Err(RuntimeError::invalid_state("codex_credential_refresh_failed"));
  }
  serde_json::from_slice(&response.body).map_err(|_| RuntimeError::invalid_state("codex_credential_refresh_failed"))
}

/// Headers the Codex backend requires in addition to the account id. `session_id`
/// identifies one dispatched route, which is the widest scope this stateless
/// transport knows about.
pub(super) fn request_headers(session_id: &str) -> [(String, String); 3] {
  [
    ("OpenAI-Beta".to_string(), "responses=experimental".to_string()),
    ("originator".to_string(), ORIGINATOR.to_string()),
    ("session_id".to_string(), session_id.to_string()),
  ]
}

pub(super) fn jwt_claim(token: &str, name: &str) -> Option<String> {
  let claim = jwt_payload(token)?.get(name)?.clone();
  claim
    .as_str()
    .map(str::to_string)
    .or_else(|| claim.get("chatgpt_account_id")?.as_str().map(str::to_string))
}

fn jwt_expiry(token: &str) -> Option<i64> {
  jwt_payload(token)?.get("exp")?.as_i64()
}

fn jwt_payload(token: &str) -> Option<serde_json::Value> {
  use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
  let payload = token.split('.').nth(1)?;
  serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()
}

#[cfg(test)]
mod tests {
  use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
  use serde_json::json;

  use super::*;

  fn token(expires_at: i64) -> String {
    let payload = URL_SAFE_NO_PAD.encode(
      json!({ "exp": expires_at, "https://api.openai.com/auth": { "chatgpt_account_id": "acct_123" } }).to_string(),
    );
    format!("header.{payload}.signature")
  }

  fn credential() -> CodexOAuthCredential {
    parse(
      &json!({
        "type": "codex_oauth",
        "access_token": token(0),
        "refresh_token": "old-refresh",
        "id_token": "id",
      })
      .to_string(),
    )
    .unwrap()
  }

  #[test]
  fn stores_the_rotated_refresh_token() {
    let mut credential = credential();
    apply_refreshed(
      &mut credential,
      RefreshResponse {
        access_token: "new-access".to_string(),
        refresh_token: Some("new-refresh".to_string()),
      },
    );
    assert_eq!(credential.access_token, "new-access");
    assert_eq!(credential.refresh_token, "new-refresh");
  }

  #[test]
  fn keeps_the_stored_refresh_token_when_the_response_omits_one() {
    let mut credential = credential();
    apply_refreshed(
      &mut credential,
      RefreshResponse {
        access_token: "new-access".to_string(),
        refresh_token: None,
      },
    );
    assert_eq!(credential.refresh_token, "old-refresh");
  }

  #[test]
  fn round_trips_unknown_credential_fields() {
    let mut credential = credential();
    apply_refreshed(
      &mut credential,
      RefreshResponse {
        access_token: "new-access".to_string(),
        refresh_token: Some("new-refresh".to_string()),
      },
    );
    let serialized = serde_json::to_value(&credential).unwrap();
    assert_eq!(serialized["type"], "codex_oauth");
    assert_eq!(serialized["id_token"], "id");
    assert_eq!(serialized["refresh_token"], "new-refresh");
  }

  #[test]
  fn refreshes_only_within_the_expiry_skew() {
    assert!(needs_refresh(&token(1_000), 1_000));
    assert!(needs_refresh(&token(1_000), 1_000 - EXPIRY_SKEW_SECONDS));
    assert!(!needs_refresh(&token(1_000), 1_000 - EXPIRY_SKEW_SECONDS - 1));
    assert!(needs_refresh("not-a-jwt", 0));
  }

  #[test]
  fn reads_the_codex_account_from_the_access_token() {
    assert_eq!(
      jwt_claim(&token(4_102_444_800), "https://api.openai.com/auth"),
      Some("acct_123".to_string())
    );
  }

  #[test]
  fn rejects_credentials_that_are_not_codex_oauth() {
    assert!(parse(&json!({ "type": "api_key", "access_token": "a", "refresh_token": "b" }).to_string()).is_err());
    assert!(parse(&json!({ "type": "codex_oauth", "access_token": " ", "refresh_token": "b" }).to_string()).is_err());
  }
}
