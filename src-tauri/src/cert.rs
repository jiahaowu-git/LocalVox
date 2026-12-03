//! 自签名 TLS 证书动态生成（绑定局域网 IPv4 SAN）
//!
//! 浏览器调用 getDisplayMedia / getUserMedia / WakeLock 均要求 HTTPS，
//! 这里在启动时生成一张包含本机所有局域网 IPv4 + 127.0.0.1 + localhost 的自签名证书，
//! 手机端首次访问只需点击一次“继续访问（信任证书）”。

use rcgen::{Certificate, KeyPair};

pub struct CertBundle {
    pub cert_der: Vec<u8>,
    pub key_der: Vec<u8>,
}

/// 为给定的 IP 列表生成自签名证书（有效期 10 年，避免频繁重新信任）
pub fn generate_self_signed(ips: &[String]) -> Result<CertBundle, String> {
    let mut sans: Vec<String> = vec!["localhost".to_string(), "127.0.0.1".to_string()];
    for ip in ips {
        if !sans.iter().any(|s| s == ip) {
            sans.push(ip.clone());
        }
    }

    let key_pair = KeyPair::generate().map_err(|e| format!("生成私钥失败: {e}"))?;
    let mut params = rcgen::CertificateParams::new(sans).map_err(|e| format!("证书参数错误: {e}"))?;
    params.distinguished_name.push(rcgen::DnType::CommonName, "LocalVox");
    params.distinguished_name.push(rcgen::DnType::OrganizationName, "LocalVox");
    params.not_before = rcgen::date_time_ymd(2024, 1, 1);
    params.not_after = rcgen::date_time_ymd(2036, 1, 1);

    let cert: Certificate = params
        .self_signed(&key_pair)
        .map_err(|e| format!("证书签发失败: {e}"))?;

    Ok(CertBundle {
        cert_der: cert.der().to_vec(),
        key_der: key_pair.serialize_der(),
    })
}
