// SPDX-License-Identifier: AGPL-3.0-or-later
//! `CLIENT_IP_HEADER` over the real server: a configured header drives the
//! sign-in limit and the address recorded on sessions, other client-address
//! headers in the same request are ignored, a missing or invalid configured
//! value never falls back to them, and an invalid configured header name
//! stops startup with a clear message.

mod common;

use common::{TestServer, set_cookie_value};
use krausen_auth::{password, user_service};
use leptos::server_fn::ServerFn;
use reqwest::StatusCode;

fn login_path() -> &'static str {
    <krausen_ui::server_fns::auth::LoginWithPassword as ServerFn>::PATH
}

struct PasswordAccount {
    email: String,
    password: String,
}

async fn password_account(srv: &TestServer) -> PasswordAccount {
    let email = format!("{}@example.test", uuid::Uuid::new_v4());
    let password = "correct-horse-battery-staple".to_string();
    let user = user_service::create_user(&srv.db, &email, Some("Test"), true)
        .await
        .unwrap();
    let hash = password::hash_password(&password).unwrap();
    user_service::upsert_auth_method(
        &srv.db,
        &user.user_id,
        "password",
        &serde_json::json!({"hash": hash}),
    )
    .await
    .unwrap();
    let workspace_id =
        user_service::create_workspace_for_user(&srv.db, &user.user_id, Some("Test"), &email, None)
            .await
            .unwrap();
    krausen_core::db_execute!(
        &srv.db,
        "UPDATE workspaces SET status = 'active' WHERE workspace_id = $1",
        &workspace_id
    )
    .unwrap();
    PasswordAccount { email, password }
}

async fn login(
    srv: &TestServer,
    who: &PasswordAccount,
    password: &str,
    headers: &[(&str, &str)],
) -> reqwest::Response {
    let mut request = reqwest::Client::new()
        .post(format!("{}{}", srv.base, login_path()))
        .form(&[
            ("email", who.email.as_str()),
            ("password", password),
            ("totp_code", ""),
        ]);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    request.send().await.unwrap()
}

async fn expect_login_body(response: reqwest::Response, variant: &str) -> serde_json::Value {
    assert_eq!(response.status(), StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert!(
        body.get(variant).is_some(),
        "expected the {variant} login outcome, got: {body}"
    );
    body
}

async fn session_ip(srv: &TestServer, refresh_token: &str) -> Option<String> {
    let hash = krausen_auth::token_service::hash_refresh_token(refresh_token);
    #[derive(sqlx::FromRow)]
    struct Row {
        ip_address: Option<String>,
    }
    let row = krausen_core::db_fetch_one!(
        &srv.db,
        Row,
        "SELECT ip_address FROM refresh_tokens WHERE token_hash = $1",
        &hash
    )
    .unwrap();
    row.ip_address
}

async fn configured_header_drives_the_sign_in_limit(srv: &TestServer) {
    let who = password_account(srv).await;
    let capacity = krausen_core::constants::get().rate_limits.login.ip_capacity;
    let fake_real_ip = "203.0.113.50";
    let fake_xff = "192.0.2.50";
    let configured_ip = "198.51.100.10";

    for _ in 0..capacity {
        let response = login(
            srv,
            &who,
            "wrong-password",
            &[
                ("cf-connecting-ip", configured_ip),
                ("x-real-ip", fake_real_ip),
                ("x-forwarded-for", fake_xff),
            ],
        )
        .await;
        expect_login_body(response, "Error").await;
    }

    let limited = login(
        srv,
        &who,
        "wrong-password",
        &[
            ("cf-connecting-ip", configured_ip),
            ("x-real-ip", fake_real_ip),
            ("x-forwarded-for", fake_xff),
        ],
    )
    .await;
    expect_login_body(limited, "RateLimited").await;

    // A different configured-header address is still allowed even though it
    // repeats the same faked X-Real-IP and X-Forwarded-For values.
    let other = login(
        srv,
        &who,
        "wrong-password",
        &[
            ("cf-connecting-ip", "198.51.100.11"),
            ("x-real-ip", fake_real_ip),
            ("x-forwarded-for", fake_xff),
        ],
    )
    .await;
    expect_login_body(other, "Error").await;
}

async fn configured_header_is_recorded_in_session_records(srv: &TestServer) {
    let who = password_account(srv).await;

    for (configured, expected) in [
        ("198.51.100.77", "198.51.100.77"),
        ("2001:db8::77", "2001:db8::77"),
    ] {
        let response = login(
            srv,
            &who,
            &who.password,
            &[
                ("cf-connecting-ip", configured),
                ("x-real-ip", "203.0.113.200"),
                ("x-forwarded-for", "192.0.2.200"),
                ("user-agent", "client-ip-header-test"),
            ],
        )
        .await;
        let refresh = set_cookie_value(&response, "refresh_token").expect("refresh cookie");
        expect_login_body(response, "Success").await;
        assert_eq!(
            session_ip(srv, &refresh).await.as_deref(),
            Some(expected),
            "the session record must store only the configured header's address"
        );
    }
}

async fn configured_header_applies_to_refresh_session_records(srv: &TestServer) {
    let who = common::account(srv).await;
    let response = reqwest::Client::new()
        .post(format!("{}/api/v1/auth/refresh", srv.base))
        .header("cookie", format!("refresh_token={}", who.refresh_token))
        .header("cf-connecting-ip", "2001:db8::99")
        .header("x-real-ip", "203.0.113.201")
        .header("x-forwarded-for", "192.0.2.201")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let refresh = set_cookie_value(&response, "refresh_token").expect("rotated refresh cookie");
    assert_ne!(refresh, who.refresh_token);
    assert_eq!(
        session_ip(srv, &refresh).await.as_deref(),
        Some("2001:db8::99"),
        "the refresh endpoint must record only the configured header's address"
    );
}

async fn missing_or_invalid_configured_header_uses_connection_address(srv: &TestServer) {
    let who = password_account(srv).await;

    let cases: [&[(&str, &str)]; 2] = [
        &[
            ("x-real-ip", "203.0.113.9"),
            ("x-forwarded-for", "192.0.2.9"),
        ],
        &[
            ("cf-connecting-ip", "not-an-ip"),
            ("x-real-ip", "203.0.113.9"),
            ("x-forwarded-for", "192.0.2.9"),
        ],
    ];

    for headers in cases {
        let response = login(srv, &who, &who.password, headers).await;
        let refresh = set_cookie_value(&response, "refresh_token").expect("refresh cookie");
        expect_login_body(response, "Success").await;
        assert_eq!(
            session_ip(srv, &refresh).await.as_deref(),
            Some("127.0.0.1"),
            "a missing or invalid configured header must use the connection address, not X-Real-IP or X-Forwarded-For"
        );
    }
}

async fn default_setting_without_headers_uses_connection_address(srv: &TestServer) {
    let who = password_account(srv).await;
    let response = login(srv, &who, &who.password, &[]).await;
    let refresh = set_cookie_value(&response, "refresh_token").expect("refresh cookie");
    expect_login_body(response, "Success").await;
    assert_eq!(
        session_ip(srv, &refresh).await.as_deref(),
        Some("127.0.0.1"),
        "with the setting absent and no proxy headers the connection address must be recorded"
    );
}

common::both_backends!(
    "CF-Connecting-IP";
    configured_header_drives_the_sign_in_limit,
    configured_header_is_recorded_in_session_records,
    configured_header_applies_to_refresh_session_records,
    missing_or_invalid_configured_header_uses_connection_address,
);

common::both_backends!(default_setting_without_headers_uses_connection_address);

fn run_server_with_client_ip_header(
    value: impl AsRef<std::ffi::OsStr>,
) -> std::process::Output {
    std::process::Command::new(env!("CARGO_BIN_EXE_krausen"))
        .env("CLIENT_IP_HEADER", value)
        .env("DATABASE_URL", "not a database url")
        .env("JWT_SECRET_KEY", "test-secret-at-least-32-bytes-long")
        .env(
            "ENCRYPTION_KEY",
            "dGVzdC1hZXMta2V5LWZvci11bml0LXRlc3RzISEhISE=",
        )
        .env_remove("RUST_LOG")
        .output()
        .expect("run the server binary")
}

#[test]
fn invalid_client_ip_header_stops_startup_with_a_clear_message() {
    for value in ["CF Connecting IP", ""] {
        let output = run_server_with_client_ip_header(value);
        assert!(!output.status.success(), "startup must fail for {value:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("CLIENT_IP_HEADER") && stderr.contains("valid HTTP header name"),
            "stderr for {value:?} must name CLIENT_IP_HEADER and explain why it was rejected: {stderr}"
        );
    }
}

#[cfg(unix)]
#[test]
fn non_unicode_client_ip_header_stops_startup_with_a_clear_message() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;

    let value = OsString::from_vec(vec![b'X', 0xff]);
    let output = run_server_with_client_ip_header(value);
    assert!(!output.status.success(), "startup must fail");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("CLIENT_IP_HEADER") && stderr.contains("not valid Unicode"),
        "stderr must name CLIENT_IP_HEADER and explain the encoding error: {stderr}"
    );
}
