// SPDX-License-Identifier: AGPL-3.0-or-later

//! `CLIENT_IP_HEADER` is validated once at startup before it reaches request
//! handling. A malformed name must stop the server with a message that names
//! the setting and says what is wrong.

use super::super::parse_client_ip_header;
use super::SRC;

#[test]
fn absent_client_ip_header_keeps_the_default_precedence() {
    assert_eq!(parse_client_ip_header(None).unwrap(), None);
}

#[test]
fn accepts_header_names_case_insensitively() {
    for raw in ["X-Client-IP", "X-Real-IP", "X-Forwarded-For", "x-client-ip"] {
        let parsed = parse_client_ip_header(Some(raw))
            .unwrap_or_else(|e| panic!("{raw:?} should be valid: {e}"))
            .expect("configured header");
        assert_eq!(parsed.as_str(), raw.to_ascii_lowercase());
    }
}

#[test]
fn trims_surrounding_whitespace_from_a_header_name() {
    let parsed = parse_client_ip_header(Some("  X-Client-IP  "))
        .unwrap()
        .expect("configured header");
    assert_eq!(parsed.as_str(), "x-client-ip");
}

#[test]
fn rejects_invalid_header_names_with_a_clear_message() {
    for raw in [
        "",
        "   ",
        "CF Connecting IP",
        "X-Real-IP:",
        "X-Real-IP\r\nInjected: yes",
        "héader",
        "bad/name",
    ] {
        let error =
            parse_client_ip_header(Some(raw)).expect_err(&format!("{raw:?} must be rejected"));
        assert!(
            error.contains("CLIENT_IP_HEADER"),
            "the startup error must name the setting, got: {error}"
        );
        assert!(
            error.contains("header name"),
            "the startup error must say the value is not a valid header name, got: {error}"
        );
    }
}

#[test]
fn env_setting_is_read_once_in_config_and_rejects_non_unicode() {
    assert_eq!(
        SRC.matches("env::var(\"CLIENT_IP_HEADER\")").count(),
        1,
        "CLIENT_IP_HEADER must be read into Config once at startup"
    );
    assert!(
        SRC.contains("Err(env::VarError::NotUnicode(_))"),
        "a non-Unicode CLIENT_IP_HEADER must be a startup error, not treated as unset"
    );
    assert!(
        SRC.contains("client_ip_header,"),
        "Config::from_env must store the validated header in the config"
    );
}
