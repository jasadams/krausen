// SPDX-License-Identifier: AGPL-3.0-or-later

//! Request-metadata extraction — client IP and device info.
//!
//! **Canonical.** These two functions used to be reimplemented once per
//! caller (three copies of `extract_device_info`, a fourth copy of
//! `extract_client_ip` in `krausen-ui`) because the originals lived in
//! `apps/server`, a binary crate that `krausen-ui` cannot depend on. The
//! copies diverged: the `krausen-ui` copy dropped the `peer_addr` TCP-peer
//! fallback entirely, silently keying every rate-limit bucket to
//! `"unknown"` wherever no reverse proxy supplied a client-address header.
//! See KYO-194.
//!
//! These extraction helpers now live here so every caller — REST route
//! handlers in `apps/server` and Leptos server functions in `krausen-ui` —
//! shares one implementation. Callers without connection information pass
//! `None` for the peer address explicitly.

use axum::http::{HeaderMap, HeaderName};
use std::net::IpAddr;

use crate::token_service::DeviceInfo;

/// Extract device info (user agent, IP, country) from request headers using
/// `client_ip_header` when set, or the default client-IP header precedence.
///
/// Production request paths must pass the configured `CLIENT_IP_HEADER` value
/// and the connection peer address when available; omitting the header setting
/// silently chooses the default header precedence. `oauth_client_id` is always
/// `None` here — callers that need to attach an OAuth client id (MCP token
/// issuance) set it on the returned `DeviceInfo` themselves rather than
/// reimplementing extraction.
///
/// The address comes from [`extract_client_ip`], the one place client-IP
/// headers are read.
pub fn extract_device_info(
    headers: &HeaderMap,
    peer_addr: Option<std::net::SocketAddr>,
    client_ip_header: Option<&HeaderName>,
) -> DeviceInfo {
    let user_agent = headers
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let ip_address = extract_client_ip(headers, peer_addr, client_ip_header);

    let country_code = headers
        .get("cf-ipcountry")
        .and_then(|v| v.to_str().ok())
        .filter(|s| *s != "XX")
        .map(|s| s.to_uppercase());

    DeviceInfo {
        user_agent,
        ip_address: Some(ip_address),
        country_code,
        oauth_client_id: None,
    }
}

/// Extract client IP from request headers, optionally restricted to one
/// configured header, with a TCP peer address fallback.
///
/// This is the single place client-IP headers are read. Header-sourced values
/// are validated with `IpAddr::parse()` and returned as the trimmed input text
/// (the address text is not normalised). Invalid or missing header values fall
/// through to the TCP peer address, then `"unknown"`.
///
/// When `client_ip_header` is `None`, the precedence is:
///
/// 1. **`X-Real-IP`** (preferred) — a reverse proxy can set this from the
///    connection source and overwrite any client-supplied value.
/// 2. **`X-Forwarded-For`** (fallback, first entry) — proxies commonly append
///    to an existing value, so a client can inject a fake first entry.
/// 3. **Peer address** — the direct TCP socket address.
///
/// When `client_ip_header` is `Some(header)` (from `CLIENT_IP_HEADER`), only
/// that header is read. It must appear at most once and hold a single IPv4 or
/// IPv6 address; repeated headers and comma-separated lists are invalid, so
/// `X-Forwarded-For` is not a good choice. A missing or invalid value falls
/// through to the peer address when available, otherwise `"unknown"`; no other
/// header is ever consulted.
///
/// Returns `"unknown"` if no valid IP can be determined.
///
/// # Examples
///
/// ```
/// # use axum::http::HeaderMap;
/// # use krausen_auth::request_meta::extract_client_ip;
/// let mut headers = HeaderMap::new();
/// headers.insert("x-real-ip", "1.2.3.4".parse().unwrap());
/// headers.insert("x-forwarded-for", "8.8.8.8, 1.2.3.4".parse().unwrap());
/// // X-Real-IP wins even though XFF is also present:
/// assert_eq!(extract_client_ip(&headers, None, None), "1.2.3.4");
/// ```
pub fn extract_client_ip(
    headers: &HeaderMap,
    peer_addr: Option<std::net::SocketAddr>,
    client_ip_header: Option<&HeaderName>,
) -> String {
    let header_ip = match client_ip_header {
        Some(header) => {
            let mut values = headers.get_all(header).iter();
            match (values.next(), values.next()) {
                (Some(value), None) => {
                    value.to_str().ok().and_then(valid_ip).map(str::to_owned)
                }
                _ => None,
            }
        }
        None => {
            // 1. X-Real-IP — a proxy that sets it can overwrite client values.
            let real_ip = headers
                .get("x-real-ip")
                .and_then(|v| v.to_str().ok())
                .and_then(valid_ip)
                .map(str::to_owned);

            // 2. X-Forwarded-For — proxies commonly append rather than replace,
            //    so clients can inject fake first entries. Use first as fallback.
            real_ip.or_else(|| {
                headers
                    .get("x-forwarded-for")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|xff| xff.split(',').next())
                    .and_then(valid_ip)
                    .map(str::to_owned)
            })
        }
    };

    header_ip
        // 3. TCP peer address — direct connection without a header source.
        .or_else(|| peer_addr.map(|addr| addr.ip().to_string()))
        .unwrap_or_else(|| "unknown".to_string())
}

fn valid_ip(raw: &str) -> Option<&str> {
    let ip = raw.trim();
    (!ip.is_empty() && ip.parse::<IpAddr>().is_ok()).then_some(ip)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};

    #[test]
    fn prefers_x_real_ip_over_xff() {
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", "10.0.0.1".parse().unwrap());
        headers.insert("x-forwarded-for", "8.8.8.8, 10.0.0.1".parse().unwrap());

        assert_eq!(extract_client_ip(&headers, None, None), "10.0.0.1");
    }

    #[test]
    fn falls_back_to_xff_when_no_real_ip() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "1.2.3.4, 5.6.7.8".parse().unwrap());

        assert_eq!(extract_client_ip(&headers, None, None), "1.2.3.4");
    }

    #[test]
    fn falls_back_to_peer_addr() {
        let headers = HeaderMap::new();
        let peer = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 42)), 12345);

        assert_eq!(extract_client_ip(&headers, Some(peer), None), "192.168.1.42");
    }

    #[test]
    fn returns_unknown_when_nothing_available() {
        let headers = HeaderMap::new();
        assert_eq!(extract_client_ip(&headers, None, None), "unknown");
    }

    #[test]
    fn ignores_empty_x_real_ip() {
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", "  ".parse().unwrap());
        headers.insert("x-forwarded-for", "1.2.3.4".parse().unwrap());

        assert_eq!(extract_client_ip(&headers, None, None), "1.2.3.4");
    }

    #[test]
    fn trims_whitespace_from_xff() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", " 1.2.3.4 , 5.6.7.8".parse().unwrap());

        assert_eq!(extract_client_ip(&headers, None, None), "1.2.3.4");
    }

    #[test]
    fn ignores_empty_xff() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "  ".parse().unwrap());
        let peer = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), 8080);

        assert_eq!(extract_client_ip(&headers, Some(peer), None), "127.0.0.1");
    }

    #[test]
    fn rejects_non_ip_x_real_ip() {
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", "not-an-ip".parse().unwrap());
        headers.insert("x-forwarded-for", "1.2.3.4".parse().unwrap());

        // Falls through to XFF because X-Real-IP is not a valid IP
        assert_eq!(extract_client_ip(&headers, None, None), "1.2.3.4");
    }

    #[test]
    fn rejects_non_ip_xff() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "malicious-string, 1.2.3.4".parse().unwrap());
        let peer = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)), 8080);

        // First XFF entry is not a valid IP, falls through to peer
        assert_eq!(extract_client_ip(&headers, Some(peer), None), "10.0.0.1");
    }

    #[test]
    fn accepts_ipv6_x_real_ip() {
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", "2001:db8::1".parse().unwrap());

        assert_eq!(extract_client_ip(&headers, None, None), "2001:db8::1");
    }

    #[test]
    fn default_path_preserves_valid_ipv6_text() {
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", " 2001:DB8::1 ".parse().unwrap());
        assert_eq!(extract_client_ip(&headers, None, None), "2001:DB8::1");

        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", " ::FFFF:1.2.3.4 , 203.0.113.1".parse().unwrap());
        assert_eq!(extract_client_ip(&headers, None, None), "::FFFF:1.2.3.4");
    }

    #[test]
    fn rejects_all_invalid_returns_unknown() {
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", "garbage".parse().unwrap());
        headers.insert("x-forwarded-for", "also-garbage".parse().unwrap());

        assert_eq!(extract_client_ip(&headers, None, None), "unknown");
    }

    fn configured(name: &str) -> HeaderName {
        HeaderName::from_bytes(name.as_bytes()).unwrap()
    }

    #[test]
    fn configured_header_wins_and_ignores_default_headers() {
        let mut headers = HeaderMap::new();
        headers.insert("cf-connecting-ip", "198.51.100.23".parse().unwrap());
        headers.insert("x-real-ip", "203.0.113.1".parse().unwrap());
        headers.insert("x-forwarded-for", "192.0.2.1, 198.51.100.23".parse().unwrap());
        let header = configured("CF-Connecting-IP");

        assert_eq!(
            extract_client_ip(&headers, None, Some(&header)),
            "198.51.100.23"
        );
    }

    #[test]
    fn configured_header_missing_never_falls_back_to_other_headers() {
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", "203.0.113.1".parse().unwrap());
        headers.insert("x-forwarded-for", "192.0.2.1".parse().unwrap());
        let header = configured("CF-Connecting-IP");

        assert_eq!(
            extract_client_ip(&headers, None, Some(&header)),
            "unknown"
        );
        let peer = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)), 8080);
        assert_eq!(
            extract_client_ip(&headers, Some(peer), Some(&header)),
            "10.0.0.1"
        );
    }

    #[test]
    fn configured_header_invalid_address_never_falls_back_to_other_headers() {
        let mut headers = HeaderMap::new();
        headers.insert("cf-connecting-ip", "not-an-ip".parse().unwrap());
        headers.insert("x-real-ip", "203.0.113.1".parse().unwrap());
        headers.insert("x-forwarded-for", "192.0.2.1".parse().unwrap());
        let header = configured("CF-Connecting-IP");

        assert_eq!(
            extract_client_ip(&headers, None, Some(&header)),
            "unknown"
        );
        let peer = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 2)), 8080);
        assert_eq!(
            extract_client_ip(&headers, Some(peer), Some(&header)),
            "10.0.0.2"
        );
    }

    #[test]
    fn configured_header_accepts_ipv4_and_ipv6() {
        let header = configured("CF-Connecting-IP");
        for (raw, expected) in [
            ("198.51.100.44", "198.51.100.44"),
            ("2001:db8::44", "2001:db8::44"),
            ("2001:DB8::44", "2001:DB8::44"),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert("cf-connecting-ip", raw.parse().unwrap());
            headers.insert("x-real-ip", "203.0.113.1".parse().unwrap());

            assert_eq!(
                extract_client_ip(&headers, None, Some(&header)),
                expected
            );
        }
    }

    #[test]
    fn configured_header_rejects_blank_and_comma_list_values() {
        let header = configured("CF-Connecting-IP");
        for raw in ["  ", "198.51.100.1, 203.0.113.1"] {
            let mut headers = HeaderMap::new();
            headers.insert("cf-connecting-ip", raw.parse().unwrap());
            headers.insert("x-real-ip", "203.0.113.1".parse().unwrap());

            assert_eq!(
                extract_client_ip(&headers, None, Some(&header)),
                "unknown"
            );
        }
    }

    #[test]
    fn configured_header_value_is_trimmed() {
        let header = configured("CF-Connecting-IP");
        let mut headers = HeaderMap::new();
        headers.insert("cf-connecting-ip", "  198.51.100.5  ".parse().unwrap());

        assert_eq!(
            extract_client_ip(&headers, None, Some(&header)),
            "198.51.100.5"
        );
    }

    #[test]
    fn configured_header_must_appear_only_once() {
        let header = configured("CF-Connecting-IP");
        let mut headers = HeaderMap::new();
        headers.append("cf-connecting-ip", "198.51.100.1".parse().unwrap());
        headers.append("cf-connecting-ip", "198.51.100.2".parse().unwrap());
        headers.insert("x-real-ip", "203.0.113.1".parse().unwrap());
        let peer = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 3)), 8080);

        assert_eq!(extract_client_ip(&headers, None, Some(&header)), "unknown");
        assert_eq!(
            extract_client_ip(&headers, Some(peer), Some(&header)),
            "10.0.0.3"
        );
    }

    #[test]
    fn extract_device_info_uses_configured_header_for_ip() {
        let header = configured("CF-Connecting-IP");
        let mut headers = HeaderMap::new();
        headers.insert("cf-connecting-ip", "2001:db8::5".parse().unwrap());
        headers.insert("x-real-ip", "203.0.113.1".parse().unwrap());
        headers.insert("x-forwarded-for", "192.0.2.1".parse().unwrap());

        let info = extract_device_info(&headers, None, Some(&header));
        assert_eq!(info.ip_address.as_deref(), Some("2001:db8::5"));
    }
}
