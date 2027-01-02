// SPDX-License-Identifier: AGPL-3.0-only
//! Device-local configuration for a user-configured OpenAI-compatible endpoint.
//! The synced prefs may select `custom`; only these per-vault files name a host.

use crate::io_failure_kind::IoFailureKind;
use crate::vault_io::{VaultIo, WriteOpts};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

/// The directory under `<app_config_dir>` holding one config file per vault.
pub const CUSTOM_PROVIDER_DIR_NAME: &str = "ai-custom-provider";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(rename_all = "snake_case")]
pub enum CustomUrlRejection {
    #[error("the URL is empty")]
    Empty,
    #[error("the URL must use https")]
    NotHttps,
    #[error("the URL contains whitespace")]
    Whitespace,
    #[error("the URL has no host")]
    MissingHost,
    #[error("the URL carries userinfo")]
    UserInfo,
    #[error("the URL has a query")]
    Query,
    #[error("the URL has a fragment")]
    Fragment,
    #[error("the URL host is invalid")]
    InvalidHost,
    #[error("the URL port is invalid")]
    InvalidPort,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(tag = "kind", content = "detail")]
pub enum CustomProviderError {
    #[error("filesystem error on the custom provider config")]
    Io { io_error_kind: IoFailureKind },
    #[error("no vault is unlocked")]
    VaultLocked,
    #[error("the custom provider config could not be parsed")]
    Parse,
    #[error("the custom provider URL was refused")]
    Rejected { reason: CustomUrlRejection },
    #[error("the custom provider key is invalid")]
    InvalidKey,
}

fn serialize_optional_zeroizing<S>(
    value: &Option<Zeroizing<String>>,
    serializer: S,
) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    match value {
        Some(key) => serializer.serialize_some(key.as_str()),
        None => serializer.serialize_none(),
    }
}

fn deserialize_optional_zeroizing<'de, D>(
    deserializer: D,
) -> Result<Option<Zeroizing<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?.map(Zeroizing::new))
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomProviderConfig {
    #[serde(default)]
    pub base_url: String,
    #[serde(
        default,
        serialize_with = "serialize_optional_zeroizing",
        deserialize_with = "deserialize_optional_zeroizing"
    )]
    pub api_key: Option<Zeroizing<String>>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub consent_authority: Option<String>,
}

impl std::fmt::Debug for CustomProviderConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CustomProviderConfig")
            .field("base_url", &self.base_url)
            .field("api_key", &self.api_key.as_ref().map(|_| "<redacted>"))
            .field("model", &self.model)
            .field("consent_authority", &self.consent_authority)
            .finish()
    }
}

impl CustomProviderConfig {
    pub fn endpoint(&self) -> Result<CustomEndpoint, CustomUrlRejection> {
        CustomEndpoint::parse(&self.base_url)
    }

    pub fn consent_matches(&self) -> Result<bool, CustomUrlRejection> {
        let endpoint = self.endpoint()?;
        Ok(self.consent_authority.as_deref() == Some(endpoint.authority()))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustomEndpoint {
    host: String,
    authority: String,
    base_path: String,
    port: u16,
}

pub fn canonical_authority(host: &str, port: u16) -> String {
    let host = host.to_ascii_lowercase();
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host
    };
    if port == 443 {
        host
    } else {
        format!("{host}:{port}")
    }
}

fn parse_port(raw: &str) -> Result<u16, CustomUrlRejection> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(CustomUrlRejection::InvalidPort);
    }
    let port: u16 = raw.parse().map_err(|_| CustomUrlRejection::InvalidPort)?;
    if port == 0 {
        return Err(CustomUrlRejection::InvalidPort);
    }
    Ok(port)
}

fn valid_host(host: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    if host.contains(':') {
        host.chars()
            .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
    } else {
        host.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.' || c == '_')
    }
}

impl CustomEndpoint {
    pub fn parse(base_url: &str) -> Result<Self, CustomUrlRejection> {
        if base_url.is_empty() {
            return Err(CustomUrlRejection::Empty);
        }
        if base_url
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(CustomUrlRejection::Whitespace);
        }
        if base_url.contains('#') {
            return Err(CustomUrlRejection::Fragment);
        }
        if base_url.contains('?') {
            return Err(CustomUrlRejection::Query);
        }
        let Some((scheme, rest)) = base_url.split_once("://") else {
            return Err(CustomUrlRejection::NotHttps);
        };
        if !scheme.eq_ignore_ascii_case("https") {
            return Err(CustomUrlRejection::NotHttps);
        }
        let (authority, path) = match rest.find('/') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, ""),
        };
        if authority.is_empty() {
            return Err(CustomUrlRejection::MissingHost);
        }
        if authority.contains('@') {
            return Err(CustomUrlRejection::UserInfo);
        }
        let (host, port) = if let Some(after_bracket) = authority.strip_prefix('[') {
            let Some(close) = after_bracket.find(']') else {
                return Err(CustomUrlRejection::InvalidHost);
            };
            let host = &after_bracket[..close];
            let tail = &after_bracket[close + 1..];
            let port = if tail.is_empty() {
                443
            } else if let Some(raw_port) = tail.strip_prefix(':') {
                parse_port(raw_port)?
            } else {
                return Err(CustomUrlRejection::InvalidHost);
            };
            (host, port)
        } else {
            let mut parts = authority.split(':');
            let host = parts.next().unwrap_or("");
            let port = match (parts.next(), parts.next()) {
                (None, None) => 443,
                (Some(raw_port), None) => parse_port(raw_port)?,
                _ => return Err(CustomUrlRejection::InvalidHost),
            };
            (host, port)
        };
        if host.is_empty() {
            return Err(CustomUrlRejection::MissingHost);
        }
        if !valid_host(host) {
            return Err(CustomUrlRejection::InvalidHost);
        }
        let host = host.to_ascii_lowercase();
        let authority = canonical_authority(&host, port);
        let base_path = path.trim_end_matches('/').to_string();
        Ok(Self {
            host,
            authority,
            base_path,
            port,
        })
    }

    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn authority(&self) -> &str {
        &self.authority
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn base_path(&self) -> &str {
        &self.base_path
    }

    pub fn chat_path(&self) -> String {
        format!("{}/chat/completions", self.base_path)
    }

    pub fn models_path(&self) -> String {
        format!("{}/models", self.base_path)
    }
}

/// One device-local custom-provider config per vault:
/// `<app_config_dir>/ai-custom-provider/<vault-id>.json`.
///
/// Per vault rather than one device-wide file: the provider selection is a
/// vault pref, so switching one vault away from `custom` must delete that
/// vault's endpoint, key, model and consent without touching another vault's
/// (myne-md/myne#122).
pub fn custom_provider_path_in(config_dir: &Path, vault_id: &crate::vault_id::VaultId) -> PathBuf {
    config_dir
        .join(CUSTOM_PROVIDER_DIR_NAME)
        .join(format!("{vault_id}.json"))
}

pub async fn read_custom_provider(
    io: &dyn VaultIo,
    path: &Path,
) -> Result<Option<CustomProviderConfig>, CustomProviderError> {
    let bytes = match io.read(path).await {
        Ok(bytes) => bytes,
        Err(IoFailureKind::NotFound) => return Ok(None),
        Err(io_error_kind) => {
            return Err(CustomProviderError::Io { io_error_kind });
        }
    };
    let raw = std::str::from_utf8(&bytes).map_err(|_| CustomProviderError::Parse)?;
    let config: CustomProviderConfig =
        serde_json::from_str(raw).map_err(|_| CustomProviderError::Parse)?;
    Ok(Some(config))
}

pub async fn write_custom_provider(
    io: &dyn VaultIo,
    path: &Path,
    config: &CustomProviderConfig,
) -> Result<(), CustomProviderError> {
    config
        .endpoint()
        .map_err(|reason| CustomProviderError::Rejected { reason })?;
    let body = serde_json::to_vec_pretty(config).map_err(|_| CustomProviderError::Parse)?;
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            io.create_dir_all(parent)
                .await
                .map_err(|io_error_kind| CustomProviderError::Io { io_error_kind })?;
        }
    }
    io.write(path, &body, WriteOpts::default())
        .await
        .map_err(|io_error_kind| CustomProviderError::Io { io_error_kind })
}

pub async fn clear_custom_provider(
    io: &dyn VaultIo,
    path: &Path,
) -> Result<(), CustomProviderError> {
    match io.remove_file(path).await {
        Ok(()) => Ok(()),
        Err(IoFailureKind::NotFound) => Ok(()),
        Err(io_error_kind) => Err(CustomProviderError::Io { io_error_kind }),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CustomProviderView {
    pub url: String,
    pub authority: Option<String>,
    pub consent_current: bool,
    pub has_key: bool,
    pub model: Option<String>,
}

pub fn view(config: &CustomProviderConfig) -> CustomProviderView {
    let endpoint = config.endpoint().ok();
    let authority = endpoint.as_ref().map(|e| e.authority().to_string());
    let consent_current = matches!(
        (&authority, config.consent_authority.as_deref()),
        (Some(current), Some(consented)) if current.as_str() == consented
    );
    CustomProviderView {
        url: config.base_url.clone(),
        authority,
        consent_current,
        has_key: config
            .api_key
            .as_deref()
            .is_some_and(|key| !key.trim().is_empty()),
        model: config.model.clone(),
    }
}

pub async fn get(
    io: &dyn VaultIo,
    path: &Path,
) -> Result<Option<CustomProviderView>, CustomProviderError> {
    let config = read_custom_provider(io, path).await?;
    Ok(config.as_ref().map(view))
}

pub async fn set_url(
    io: &dyn VaultIo,
    path: &Path,
    url: &str,
) -> Result<CustomProviderView, CustomProviderError> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        clear_custom_provider(io, path).await?;
        return Ok(view(&CustomProviderConfig::default()));
    }
    let endpoint = CustomEndpoint::parse(trimmed)
        .map_err(|reason| CustomProviderError::Rejected { reason })?;
    let mut config = read_custom_provider(io, path).await?.unwrap_or_default();
    if config.consent_authority.as_deref() != Some(endpoint.authority()) {
        config.consent_authority = None;
    }
    config.base_url = trimmed.to_string();
    write_custom_provider(io, path, &config).await?;
    Ok(view(&config))
}

pub async fn set_key(
    io: &dyn VaultIo,
    path: &Path,
    key: Option<String>,
) -> Result<CustomProviderView, CustomProviderError> {
    let key = key.map(Zeroizing::new);
    let trimmed = key.as_deref().map(|k| k.trim());
    let invalid = trimmed.is_some_and(|k| !k.is_empty() && k.chars().any(|c| c.is_ascii_control()));
    if invalid {
        return Err(CustomProviderError::InvalidKey);
    }
    let mut config = read_custom_provider(io, path).await?.unwrap_or_default();
    config.api_key = trimmed
        .filter(|k| !k.is_empty())
        .map(|k| Zeroizing::new(k.to_string()));
    write_custom_provider(io, path, &config).await?;
    Ok(view(&config))
}

pub async fn set_model(
    io: &dyn VaultIo,
    path: &Path,
    model: Option<String>,
) -> Result<CustomProviderView, CustomProviderError> {
    let trimmed = model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(str::to_string);
    let mut config = read_custom_provider(io, path).await?.unwrap_or_default();
    config.model = trimmed;
    write_custom_provider(io, path, &config).await?;
    Ok(view(&config))
}

pub async fn set_consent(
    io: &dyn VaultIo,
    path: &Path,
) -> Result<CustomProviderView, CustomProviderError> {
    let mut config = read_custom_provider(io, path).await?.unwrap_or_default();
    let endpoint = config
        .endpoint()
        .map_err(|reason| CustomProviderError::Rejected { reason })?;
    config.consent_authority = Some(endpoint.authority().to_string());
    write_custom_provider(io, path, &config).await?;
    Ok(view(&config))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inference::engine::{ChatMessage, ChatRole};
    use crate::inference::provider_registry::{
        build_custom_chat_body, custom_reply_was_truncated, parse_custom_chat_reply,
        parse_custom_models_reply,
    };
    use crate::test_support::{block_on, ScopedTempDir};
    use crate::vault_io::StdVaultIo;

    fn test_vault_id() -> crate::vault_id::VaultId {
        crate::vault_id::VaultId::parse("018f0000-0000-7000-8000-000000000122").expect("vault id")
    }

    fn rejection(url: &str) -> CustomUrlRejection {
        CustomEndpoint::parse(url).expect_err("url must be refused")
    }

    #[test]
    fn valid_https_urls_split_into_host_authority_base_path_and_ports() {
        let e = CustomEndpoint::parse("https://api.example.com").expect("valid");
        assert_eq!(e.host(), "api.example.com");
        assert_eq!(e.authority(), "api.example.com");
        assert_eq!(e.port(), 443);
        assert_eq!(e.base_path(), "");
        assert_eq!(e.chat_path(), "/chat/completions");
        assert_eq!(e.models_path(), "/models");

        let e = CustomEndpoint::parse("https://API.Example.COM/v1/").expect("valid");
        assert_eq!(e.host(), "api.example.com");
        assert_eq!(e.authority(), "api.example.com");
        assert_eq!(e.base_path(), "/v1");
        assert_eq!(e.chat_path(), "/v1/chat/completions");
        assert_eq!(e.models_path(), "/v1/models");

        let e = CustomEndpoint::parse("https://api.example.com:8443/v1").expect("valid");
        assert_eq!(e.authority(), "api.example.com:8443");
        assert_eq!(e.port(), 8443);

        let e = CustomEndpoint::parse("https://api.example.com:443/v1").expect("valid");
        assert_eq!(e.authority(), "api.example.com");
        assert_eq!(e.base_path(), "/v1");

        let e = CustomEndpoint::parse("https://[2001:db8::1]:8443/v1").expect("valid");
        assert_eq!(e.host(), "2001:db8::1");
        assert_eq!(e.authority(), "[2001:db8::1]:8443");
        assert_eq!(e.port(), 8443);
    }

    #[test]
    fn invalid_urls_are_refused_by_reason() {
        assert_eq!(rejection(""), CustomUrlRejection::Empty);
        assert_eq!(
            rejection("http://api.example.com"),
            CustomUrlRejection::NotHttps
        );
        assert_eq!(rejection("api.example.com"), CustomUrlRejection::NotHttps);
        assert_eq!(rejection("https://"), CustomUrlRejection::MissingHost);
        assert_eq!(rejection("https:///v1"), CustomUrlRejection::MissingHost);
        assert_eq!(
            rejection("https://user:pw@api.example.com"),
            CustomUrlRejection::UserInfo
        );
        assert_eq!(
            rejection("https://api.example.com/v1?x=1"),
            CustomUrlRejection::Query
        );
        assert_eq!(
            rejection("https://api.example.com/v1#frag"),
            CustomUrlRejection::Fragment
        );
        assert_eq!(
            rejection("https://api.example.com/ v1"),
            CustomUrlRejection::Whitespace
        );
        assert_eq!(
            rejection("https://api.example.com\n"),
            CustomUrlRejection::Whitespace
        );
        assert_eq!(
            rejection("https://api.example.com:abc"),
            CustomUrlRejection::InvalidPort
        );
        assert_eq!(
            rejection("https://api.example.com:70000"),
            CustomUrlRejection::InvalidPort
        );
        assert_eq!(
            rejection("https://api.example.com:0"),
            CustomUrlRejection::InvalidPort
        );
        assert_eq!(
            rejection("https://api.example.com:443:1"),
            CustomUrlRejection::InvalidHost
        );
        assert_eq!(
            rejection("https://[2001:db8::1"),
            CustomUrlRejection::InvalidHost
        );
        assert_eq!(
            rejection("https://bad host.example.com"),
            CustomUrlRejection::Whitespace
        );
    }

    #[test]
    fn canonical_authority_matches_consent_only_for_the_current_authority() {
        let mut cfg = CustomProviderConfig {
            base_url: "https://api.example.com/v1".into(),
            model: Some("m".into()),
            ..Default::default()
        };
        cfg.consent_authority = Some(canonical_authority("API.EXAMPLE.COM", 443));
        assert_eq!(cfg.consent_matches(), Ok(true));

        cfg.consent_authority = Some("api.example.com".into());
        assert_eq!(cfg.consent_matches(), Ok(true));

        cfg.base_url = "https://api.example.com:8443/v1".into();
        assert_eq!(cfg.consent_matches(), Ok(false));

        cfg.base_url = "https://example.org:8443/v1".into();
        cfg.consent_authority = Some("example.org:8443".into());
        assert_eq!(cfg.consent_matches(), Ok(true));

        cfg.consent_authority = Some("example.org".into());
        assert_eq!(cfg.consent_matches(), Ok(false));
    }

    #[test]
    fn absent_config_is_none_and_unparseable_is_an_error() {
        block_on(async {
            let tmp = ScopedTempDir::new("custom-provider-absent").expect("tempdir");
            let path = custom_provider_path_in(tmp.path(), &test_vault_id());
            let io = StdVaultIo;
            assert_eq!(read_custom_provider(&io, &path).await, Ok(None));

            std::fs::create_dir_all(path.parent().expect("parent")).expect("parent dir");
            std::fs::write(&path, "{not json").expect("write");
            assert_eq!(
                read_custom_provider(&io, &path).await,
                Err(CustomProviderError::Parse)
            );
        });
    }

    #[test]
    fn config_path_is_per_vault_and_clearing_one_leaves_the_other() {
        block_on(async {
            let tmp = ScopedTempDir::new("custom-provider-per-vault").expect("tempdir");
            let vault_a = test_vault_id();
            let vault_b = crate::vault_id::VaultId::parse("018f0000-0000-7000-8000-000000000123")
                .expect("vault id");
            let path_a = custom_provider_path_in(tmp.path(), &vault_a);
            let path_b = custom_provider_path_in(tmp.path(), &vault_b);
            assert_ne!(path_a, path_b);
            let io = StdVaultIo;
            let cfg = CustomProviderConfig {
                base_url: "https://api.example.com/v1".into(),
                ..Default::default()
            };
            write_custom_provider(&io, &path_a, &cfg)
                .await
                .expect("write a");
            write_custom_provider(&io, &path_b, &cfg)
                .await
                .expect("write b");
            clear_custom_provider(&io, &path_a).await.expect("clear a");
            assert_eq!(read_custom_provider(&io, &path_a).await, Ok(None));
            assert_eq!(
                read_custom_provider(&io, &path_b).await.expect("read b"),
                Some(cfg)
            );
        });
    }

    #[test]
    fn partial_config_parses_with_defaults_and_unknown_keys_are_ignored() {
        block_on(async {
            let tmp = ScopedTempDir::new("custom-provider-partial").expect("tempdir");
            let path = custom_provider_path_in(tmp.path(), &test_vault_id());
            std::fs::create_dir_all(path.parent().expect("parent")).expect("parent dir");
            std::fs::write(
                &path,
                r#"{"base_url":"https://api.example.com/v1","unknown":true}"#,
            )
            .expect("write");
            let cfg = read_custom_provider(&StdVaultIo, &path)
                .await
                .expect("read")
                .expect("present");
            assert_eq!(cfg.base_url, "https://api.example.com/v1");
            assert!(cfg.api_key.is_none());
            assert!(cfg.model.is_none());
            assert!(cfg.consent_authority.is_none());
        });
    }

    #[test]
    fn write_read_round_trip_keeps_the_key_out_of_debug_and_sets_owner_only_mode() {
        block_on(async {
            let tmp = ScopedTempDir::new("custom-provider-roundtrip").expect("tempdir");
            let path = custom_provider_path_in(tmp.path(), &test_vault_id());
            let io = StdVaultIo;
            let cfg = CustomProviderConfig {
                base_url: "https://api.example.com:8443/v1".into(),
                api_key: Some(Zeroizing::new("sk-test-secret".into())),
                model: Some("some-model".into()),
                consent_authority: Some("api.example.com:8443".into()),
            };
            assert!(!format!("{cfg:?}").contains("sk-test-secret"));

            write_custom_provider(&io, &path, &cfg)
                .await
                .expect("write");
            let back = read_custom_provider(&io, &path)
                .await
                .expect("read")
                .expect("present");
            assert_eq!(back, cfg);
            assert_eq!(
                back.api_key.as_ref().map(|k| k.as_str()),
                Some("sk-test-secret")
            );
            assert_eq!(
                back.endpoint().expect("endpoint").authority(),
                "api.example.com:8443"
            );

            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(&path)
                    .expect("metadata")
                    .permissions()
                    .mode()
                    & 0o777;
                assert_eq!(mode, 0o600);
            }

            clear_custom_provider(&io, &path).await.expect("clear");
            assert_eq!(read_custom_provider(&io, &path).await, Ok(None));
            clear_custom_provider(&io, &path)
                .await
                .expect("clearing absent is fine");
        });
    }

    #[test]
    fn write_refuses_an_invalid_url_without_creating_the_file() {
        block_on(async {
            let tmp = ScopedTempDir::new("custom-provider-refuse").expect("tempdir");
            let path = custom_provider_path_in(tmp.path(), &test_vault_id());
            let cfg = CustomProviderConfig {
                base_url: "http://api.example.com".into(),
                ..Default::default()
            };
            assert_eq!(
                write_custom_provider(&StdVaultIo, &path, &cfg).await,
                Err(CustomProviderError::Rejected {
                    reason: CustomUrlRejection::NotHttps
                })
            );
            assert!(!path.exists());
        });
    }

    #[test]
    fn custom_chat_body_omits_empty_system_turns_and_markers_and_parses_replies() {
        let messages = vec![
            ChatMessage {
                role: ChatRole::User,
                content: "hi".into(),
            },
            ChatMessage {
                role: ChatRole::Assistant,
                content: "there".into(),
            },
        ];
        let body = build_custom_chat_body("some-model", "", &messages, None);
        let v: serde_json::Value = serde_json::from_slice(&body).expect("json");
        assert_eq!(v["model"], "some-model");
        assert_eq!(v["stream"], false);
        assert_eq!(v["messages"].as_array().expect("array").len(), 2);
        assert!(v.get("max_tokens").is_none());
        assert!(v.get("provider").is_none());
        assert!(!String::from_utf8_lossy(&body).contains("cache_control"));

        let with_system = build_custom_chat_body("some-model", "rules", &messages, Some(42));
        let v: serde_json::Value = serde_json::from_slice(&with_system).expect("json");
        assert_eq!(v["messages"][0]["role"], "system");
        assert_eq!(v["messages"][0]["content"], "rules");
        assert_eq!(v["max_tokens"], 42);
        assert!(v.get("provider").is_none());
        assert!(!String::from_utf8_lossy(&with_system).contains("cache_control"));

        assert_eq!(
            parse_custom_chat_reply(br#"{"choices":[{"message":{"content":"hello"}}]}"#),
            Ok("hello".into())
        );
        // A reply with no content field is a shape we do not model, not an
        // empty answer (myne-md/myne#122 review): the shared classification
        // makes it `Malformed`.
        assert_eq!(
            parse_custom_chat_reply(br#"{"choices":[{"message":{}}]}"#),
            Err(crate::inference::provider_registry::ProviderCodecError::Malformed)
        );
        assert_eq!(
            parse_custom_chat_reply(b"not json"),
            Err(crate::inference::provider_registry::ProviderCodecError::Malformed)
        );
        assert!(custom_reply_was_truncated(
            br#"{"choices":[{"message":{"content":"x"},"finish_reason":"length"}]}"#
        ));
        assert!(!custom_reply_was_truncated(
            br#"{"choices":[{"message":{"content":"x"},"finish_reason":"stop"}]}"#
        ));
    }

    fn expected_view(
        url: &str,
        authority: Option<&str>,
        consent_current: bool,
        has_key: bool,
        model: Option<&str>,
    ) -> CustomProviderView {
        CustomProviderView {
            url: url.into(),
            authority: authority.map(str::to_string),
            consent_current,
            has_key,
            model: model.map(str::to_string),
        }
    }

    #[test]
    fn empty_url_clears_everything() {
        block_on(async {
            let tmp = ScopedTempDir::new("custom-ops-empty").expect("tempdir");
            let path = custom_provider_path_in(tmp.path(), &test_vault_id());
            let io = StdVaultIo;
            set_url(&io, &path, "https://api.example.com/v1")
                .await
                .expect("url");
            set_key(&io, &path, Some("sk-test".into()))
                .await
                .expect("key");
            set_model(&io, &path, Some("some-model".into()))
                .await
                .expect("model");
            set_consent(&io, &path).await.expect("consent");
            let cleared = set_url(&io, &path, "   ").await.expect("clear");
            assert_eq!(cleared, expected_view("", None, false, false, None));
            assert_eq!(get(&io, &path).await, Ok(None));
        });
    }

    #[test]
    fn save_keeps_key_model_and_host_scoped_consent() {
        block_on(async {
            let tmp = ScopedTempDir::new("custom-ops-save").expect("tempdir");
            let path = custom_provider_path_in(tmp.path(), &test_vault_id());
            let io = StdVaultIo;
            set_url(&io, &path, "https://api.example.com/v1")
                .await
                .expect("url");
            set_key(&io, &path, Some(" sk-test ".into()))
                .await
                .expect("key");
            set_model(&io, &path, Some(" some-model ".into()))
                .await
                .expect("model");
            let consented = set_consent(&io, &path).await.expect("consent");
            assert_eq!(
                consented,
                expected_view(
                    "https://api.example.com/v1",
                    Some("api.example.com"),
                    true,
                    true,
                    Some("some-model")
                )
            );
            let same_host = set_url(&io, &path, "https://api.example.com/v2")
                .await
                .expect("same host");
            assert_eq!(
                same_host,
                expected_view(
                    "https://api.example.com/v2",
                    Some("api.example.com"),
                    true,
                    true,
                    Some("some-model")
                )
            );
            let changed_host = set_url(&io, &path, "https://example.org/v1")
                .await
                .expect("new host");
            assert_eq!(
                changed_host,
                expected_view(
                    "https://example.org/v1",
                    Some("example.org"),
                    false,
                    true,
                    Some("some-model")
                )
            );
            let stored = read_custom_provider(&io, &path)
                .await
                .expect("read")
                .expect("config");
            assert_eq!(stored.consent_authority, None);
        });
    }

    #[test]
    fn consent_sets_authority_and_refuses_without_a_valid_url() {
        block_on(async {
            let tmp = ScopedTempDir::new("custom-ops-consent").expect("tempdir");
            let path = custom_provider_path_in(tmp.path(), &test_vault_id());
            let io = StdVaultIo;
            assert_eq!(
                set_consent(&io, &path).await,
                Err(CustomProviderError::Rejected {
                    reason: CustomUrlRejection::Empty
                })
            );
            set_url(&io, &path, "https://api.example.com/v1")
                .await
                .expect("url");
            let consented = set_consent(&io, &path).await.expect("consent");
            assert_eq!(consented.authority.as_deref(), Some("api.example.com"));
            assert!(consented.consent_current);
        });
    }

    #[test]
    fn key_shape_is_checked_and_clearing_works() {
        block_on(async {
            let tmp = ScopedTempDir::new("custom-ops-key").expect("tempdir");
            let path = custom_provider_path_in(tmp.path(), &test_vault_id());
            let io = StdVaultIo;
            set_url(&io, &path, "https://api.example.com/v1")
                .await
                .expect("url");
            assert_eq!(
                set_key(&io, &path, Some("sk-\r\nX: 1".into())).await,
                Err(CustomProviderError::InvalidKey)
            );
            let set = set_key(&io, &path, Some("sk-test".into()))
                .await
                .expect("key");
            assert!(set.has_key);
            let cleared = set_key(&io, &path, Some("   ".into()))
                .await
                .expect("clear whitespace");
            assert!(!cleared.has_key);
            let none = set_key(&io, &path, None).await.expect("clear none");
            assert!(!none.has_key);
        });
    }

    #[test]
    fn view_computes_authority_consent_and_key_state() {
        block_on(async {
            let tmp = ScopedTempDir::new("custom-ops-view").expect("tempdir");
            let path = custom_provider_path_in(tmp.path(), &test_vault_id());
            let io = StdVaultIo;
            assert_eq!(get(&io, &path).await, Ok(None));
            set_url(&io, &path, "https://api.example.com:8443/v1")
                .await
                .expect("url");
            set_key(&io, &path, Some("sk-test".into()))
                .await
                .expect("key");
            let before = get(&io, &path).await.expect("read").expect("present");
            assert_eq!(
                before,
                expected_view(
                    "https://api.example.com:8443/v1",
                    Some("api.example.com:8443"),
                    false,
                    true,
                    None
                )
            );
            set_consent(&io, &path).await.expect("consent");
            let after = get(&io, &path).await.expect("read").expect("present");
            assert!(after.consent_current);
        });
    }

    #[test]
    fn custom_model_list_uses_ids_and_fails_open_without_architecture() {
        let raw = br#"{"data":[
            {"id":"a/model","architecture":{"input_modalities":["text"],"output_modalities":["text"]}},
            {"id":"b/image","architecture":{"input_modalities":["text"],"output_modalities":["image"]}},
            {"id":"c/model"}
        ]}"#;
        let models = parse_custom_models_reply(raw).expect("parse");
        assert_eq!(
            models
                .iter()
                .map(|m| (m.id.as_str(), m.text_capable))
                .collect::<Vec<_>>(),
            vec![("a/model", true), ("b/image", false), ("c/model", true),]
        );
        assert_eq!(
            parse_custom_models_reply(b"not json"),
            Err(crate::inference::provider_registry::ProviderCodecError::Malformed)
        );
    }
}
