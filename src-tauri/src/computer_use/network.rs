//! Defence-in-depth URL and resolution checks; not an outbound firewall.
use std::{
    collections::BTreeSet,
    net::{IpAddr, Ipv4Addr},
};

#[derive(Debug, PartialEq, Eq)]
pub enum NetworkError {
    InvalidUrl,
    ForbiddenScheme,
    ForbiddenHost,
    NotAllowlisted,
    NoAddresses,
    ForbiddenAddress,
    ResolutionChanged,
}

/// Exact canonical DNS names and HTTPS ports only. No wildcards or IP literals.
#[derive(Default)]
pub struct NetworkPolicy {
    allowed: BTreeSet<(String, u16)>,
}

impl NetworkPolicy {
    pub fn allow(&mut self, host: &str, port: u16) -> Result<(), NetworkError> {
        if port == 0
            || host.is_empty()
            || !host.is_ascii()
            || host.ends_with('.')
            || host.contains(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '.'))
            || host.parse::<IpAddr>().is_ok()
        {
            return Err(NetworkError::ForbiddenHost);
        }
        let host = host.to_ascii_lowercase();
        if !host.contains('.')
            || host.split('.').any(|label| {
                label.is_empty()
                    || label.len() > 63
                    || label.starts_with('-')
                    || label.ends_with('-')
            })
        {
            return Err(NetworkError::ForbiddenHost);
        }
        self.allowed.insert((host, port));
        Ok(())
    }

    pub fn check_url(&self, input: &str) -> Result<(String, u16), NetworkError> {
        let url = reqwest::Url::parse(input).map_err(|_| NetworkError::InvalidUrl)?;
        if url.scheme() != "https" {
            return Err(NetworkError::ForbiddenScheme);
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Err(NetworkError::ForbiddenHost);
        }
        let host = url
            .host_str()
            .ok_or(NetworkError::ForbiddenHost)?
            .to_ascii_lowercase();
        if host.parse::<IpAddr>().is_ok() || host.starts_with('[') || host.ends_with('.') {
            return Err(NetworkError::ForbiddenHost);
        }
        let port = url
            .port_or_known_default()
            .ok_or(NetworkError::InvalidUrl)?;
        if !self.allowed.contains(&(host.clone(), port)) {
            return Err(NetworkError::NotAllowlisted);
        }
        Ok((host, port))
    }
}

/// A proxy must connect directly to one of these validated IPs, without resolving again.
/// This object by itself does not enforce that transport behaviour.
pub struct ResolutionPin(BTreeSet<IpAddr>);

impl ResolutionPin {
    pub fn new(addresses: impl IntoIterator<Item = IpAddr>) -> Result<Self, NetworkError> {
        let addresses: BTreeSet<_> = addresses.into_iter().collect();
        if addresses.is_empty() {
            return Err(NetworkError::NoAddresses);
        }
        if addresses.iter().any(|ip| !public_address(*ip)) {
            return Err(NetworkError::ForbiddenAddress);
        }
        Ok(Self(addresses))
    }

    pub fn verify(&self, addresses: impl IntoIterator<Item = IpAddr>) -> Result<(), NetworkError> {
        let current = Self::new(addresses)?;
        if self.0 != current.0 {
            return Err(NetworkError::ResolutionChanged);
        }
        Ok(())
    }
}

fn public_address(ip: IpAddr) -> bool {
    // IPv6 is denied until all transition, mapped, reserved and OS policy cases are verified.
    let IpAddr::V4(ip) = ip else {
        return false;
    };
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a == 10
        || a == 127
        || a >= 224
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && (b == 168 || b == 0 || (b == 88 && c == 99)))
        || (a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)))
        || (a == 203 && b == 0 && c == 113)
        || ip == Ipv4Addr::BROADCAST)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn exact_https_only() {
        let mut p = NetworkPolicy::default();
        p.allow("example.com", 443).unwrap();
        assert!(p.check_url("https://example.com/path").is_ok());
        for value in [
            "http://example.com",
            "file:///example.com",
            "data:text/plain,hello",
            "javascript:alert(1)",
            "chrome://settings",
            "edge://settings",
            "https://sub.example.com",
            "https://example.com.evil.test",
            "https://example.com:444",
            "https://example.com@evil.test",
            "https://127.0.0.1",
            "https://[::1]",
        ] {
            assert!(p.check_url(value).is_err(), "{value}");
        }
        assert!(p.allow("*.example.com", 443).is_err());
    }

    #[test]
    fn reject_private_and_changed_resolutions() {
        for address in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.1.1",
            "192.168.0.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::1",
        ] {
            assert!(ResolutionPin::new([ip(address)]).is_err(), "{address}");
        }
        let pin = ResolutionPin::new([ip("1.1.1.1")]).unwrap();
        assert!(pin.verify([ip("1.1.1.1")]).is_ok());
        assert!(pin.verify([ip("1.1.1.1"), ip("127.0.0.1")]).is_err());
        assert_eq!(
            pin.verify([ip("8.8.8.8")]),
            Err(NetworkError::ResolutionChanged)
        );
    }
}
