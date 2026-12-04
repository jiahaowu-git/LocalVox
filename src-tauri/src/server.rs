//! 单端口 HTTPS 静态资源 + WSS 信令服务、4 位匹配码校验
//!
//! 手机端静态网页（HTTPS）与 WebSocket 信令（WSS）挂载在同一 IP/端口，
//! 避免 iOS Safari / Android Chrome 因第二端口未确认证书而拦截 WSS。

use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::{header, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use rand::Rng;
use rust_embed::RustEmbed;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::cert;
use crate::volume::{VolumeHandle, VolumeState};

pub const DEFAULT_PORT: u16 = 8443;
const MAX_FAILED_ATTEMPTS: u8 = 5;
const LOCK_DURATION: Duration = Duration::from_secs(30);
const AUTH_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(RustEmbed)]
#[folder = "../dist-mobile/"]
struct MobileAssets;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub ready: bool,
    pub url: String,
    pub ip: String,
    pub port: u16,
    pub pairing_code: String,
    pub is_paired: bool,
    /// 本机所有可用局域网 IPv4（用于多网卡切换）
    pub ips: Vec<String>,
}

impl Default for ServerInfo {
    fn default() -> Self {
        Self {
            ready: false,
            url: String::new(),
            ip: String::new(),
            port: DEFAULT_PORT,
            pairing_code: String::new(),
            is_paired: false,
            ips: Vec::new(),
        }
    }
}

#[derive(Default)]
pub struct PairingState {
    pub current_code: String,
    pub active_session_token: Option<String>,
    pub failed_attempts: u8,
    pub lock_until: Option<Instant>,
    /// 当前已鉴权手机连接的下行发送端（含连接 id，用于识别过期连接）
    pub mobile_tx: Option<(u64, mpsc::UnboundedSender<String>)>,
    pub next_mobile_id: u64,
}

pub struct ServerState {
    pub pairing: Arc<Mutex<PairingState>>,
    pub info: Mutex<ServerInfo>,
    pub volume: std::sync::OnceLock<VolumeHandle>,
    pub capture: std::sync::OnceLock<crate::capture::CaptureHandle>,
    /// 当前 HTTPS 服务句柄（切换 IP 时用于优雅关闭后重建）
    pub server: Mutex<Option<axum_server::Handle>>,
    /// 服务重建代号，用于识别旧服务任务是否已被新服务替代
    pub server_gen: std::sync::atomic::AtomicU64,
    /// 用户手动选择的局域网 IP
    pub preferred_ip: Mutex<Option<String>>,
}

impl Default for ServerState {
    fn default() -> Self {
        Self {
            pairing: Arc::new(Mutex::new(PairingState {
                current_code: new_code(),
                ..Default::default()
            })),
            info: Mutex::new(ServerInfo::default()),
            volume: std::sync::OnceLock::new(),
            capture: std::sync::OnceLock::new(),
            server: Mutex::new(None),
            server_gen: std::sync::atomic::AtomicU64::new(0),
            preferred_ip: Mutex::new(None),
        }
    }
}

#[tauri::command]
pub fn start_capture(
    state: tauri::State<'_, ServerState>,
    on_chunk: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
) -> Result<crate::capture::CaptureInfo, String> {
    state
        .capture
        .get()
        .ok_or("系统音频采集服务不可用")?
        .start(on_chunk)
}

#[tauri::command]
pub fn stop_capture(state: tauri::State<'_, ServerState>) {
    if let Some(c) = state.capture.get() {
        c.stop()
    }
}

fn new_code() -> String {
    rand::thread_rng().gen_range(1000..=9999).to_string()
}

fn snapshot_info(state: &ServerState) -> ServerInfo {
    let pairing = state.pairing.lock().unwrap();
    let mut info = state.info.lock().unwrap().clone();
    info.ips = local_ipv4s();
    info.pairing_code = pairing.current_code.clone();
    info.is_paired = pairing.mobile_tx.is_some();
    info
}

fn current_volume(app: &AppHandle) -> VolumeState {
    app.state::<ServerState>()
        .volume
        .get()
        .and_then(|v| v.get())
        .unwrap_or(VolumeState { volume: 0, muted: false })
}

/// 下发给手机端展示的电脑信息：设备名称 + 当前监听地址
fn host_info(state: &ServerState) -> serde_json::Value {
    let (ip, port) = {
        let info = state.info.lock().unwrap();
        (info.ip.clone(), info.port)
    };
    let name = std::env::var("COMPUTERNAME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "我的电脑".to_string());
    serde_json::json!({ "name": name, "address": format!("{ip}:{port}") })
}

/// 向已连接手机广播 volume:sync（WSS 通道）
pub fn broadcast_volume_sync(pairing: &Arc<Mutex<PairingState>>, state: VolumeState) {
    let msg = serde_json::json!({ "type": "volume:sync", "payload": state });
    send_to_mobile(pairing, msg.to_string());
}

fn send_to_mobile(pairing: &Arc<Mutex<PairingState>>, msg: String) {
    let p = pairing.lock().unwrap();
    if let Some((_, tx)) = &p.mobile_tx {
        let _ = tx.send(msg);
    }
}

// ---------------- Tauri IPC 命令 ----------------

#[tauri::command]
pub fn get_server_info(state: tauri::State<'_, ServerState>) -> ServerInfo {
    snapshot_info(&state)
}

#[tauri::command]
pub fn refresh_pairing_code(app: AppHandle, state: tauri::State<'_, ServerState>) -> ServerInfo {
    {
        let mut p = state.pairing.lock().unwrap();
        if let Some((_, tx)) = p.mobile_tx.take() {
            let _ = tx.send(r#"{"type":"kicked","payload":{"reason":"CODE_REFRESHED"}}"#.to_string());
        }
        p.active_session_token = None;
        p.failed_attempts = 0;
        p.lock_until = None;
        p.current_code = new_code();
    }
    let _ = app.emit("mobile-disconnected", ());
    snapshot_info(&state)
}

#[tauri::command]
pub fn disconnect_mobile(app: AppHandle, state: tauri::State<'_, ServerState>) -> ServerInfo {
    {
        let mut p = state.pairing.lock().unwrap();
        if let Some((_, tx)) = p.mobile_tx.take() {
            let _ = tx.send(r#"{"type":"kicked","payload":{"reason":"DISCONNECTED"}}"#.to_string());
        }
        p.active_session_token = None;
        p.failed_attempts = 0;
        p.lock_until = None;
    }
    let _ = app.emit("mobile-disconnected", ());
    snapshot_info(&state)
}

#[tauri::command]
pub fn list_local_ips() -> Vec<String> {
    local_ipv4s()
}

/// 切换局域网 IP：断开当前手机，关闭旧 HTTPS 服务并以新 IP 重建证书与服务（保持端口）
#[tauri::command]
pub fn set_local_ip(app: AppHandle, state: tauri::State<'_, ServerState>, ip: String) -> Result<ServerInfo, String> {
    if !local_ipv4s().contains(&ip) {
        return Err(format!("{ip} 不是本机可用的局域网 IPv4"));
    }
    disconnect_mobile(app.clone(), state.clone());
    let port = state.info.lock().unwrap().port;
    *state.preferred_ip.lock().unwrap() = Some(ip.clone());
    if let Some(h) = state.server.lock().unwrap().take() {
        h.shutdown();
    }
    {
        let mut info = state.info.lock().unwrap();
        info.ready = false;
        info.ip = ip.clone();
        info.url = format!("https://{ip}:{port}");
    }
    let info = snapshot_info(&state);
    let _ = app.emit("server-info", info.clone());
    spawn_server_with_port(app, Some(port));
    Ok(info)
}

/// 用系统默认浏览器打开 VB-CABLE 驱动下载页
#[tauri::command]
pub fn open_download_page() -> Result<(), String> {
    let url = windows::core::HSTRING::from("https://vb-audio.com/Cable/");
    let hinst = unsafe {
        windows::Win32::UI::Shell::ShellExecuteW(
            None,
            windows::core::w!("open"),
            &url,
            None,
            None,
            windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL,
        )
    };
    // ShellExecuteW 返回值 > 32 表示成功
    if (hinst.0 as isize) > 32 {
        Ok(())
    } else {
        Err("无法打开浏览器，请手动访问 https://vb-audio.com/Cable/".to_string())
    }
}

#[tauri::command]
pub fn send_signal_to_mobile(message: String, state: tauri::State<'_, ServerState>) -> Result<(), String> {
    let p = state.pairing.lock().unwrap();
    match &p.mobile_tx {
        Some((_, tx)) => tx.send(message).map_err(|_| "手机未连接".to_string()),
        None => Err("手机未连接".to_string()),
    }
}

#[tauri::command]
pub fn get_volume(state: tauri::State<'_, ServerState>) -> VolumeState {
    state.volume.get().and_then(|v| v.get()).unwrap_or(VolumeState { volume: 0, muted: false })
}

#[tauri::command]
pub fn set_volume(app: AppHandle, state: tauri::State<'_, ServerState>, volume: VolumeState) -> Result<(), String> {
    let handle = state.volume.get().ok_or("系统音量服务不可用")?;
    if !handle.set(VolumeState { volume: volume.volume.min(100), muted: volume.muted }) {
        return Err("设置系统音量失败".to_string());
    }
    // 立即同步桌面 UI 与手机端（轮询作为兜底）
    let _ = app.emit("volume-sync", volume);
    Ok(())
}

// ---------------- 服务启动 ----------------

pub fn spawn_server(app: AppHandle) {
    spawn_server_with_port(app, None)
}

pub fn spawn_server_with_port(app: AppHandle, port: Option<u16>) {
    tauri::async_runtime::spawn(async move {
        if let Err(e) = run_server(app.clone(), port).await {
            eprintln!("[LocalVox] 服务启动失败: {e}");
            let state = app.state::<ServerState>();
            let mut info = state.info.lock().unwrap();
            info.url = format!("服务启动失败: {e}");
            info.ready = false;
        }
    });
}

async fn run_server(app: AppHandle, port_opt: Option<u16>) -> Result<(), String> {
    let app2 = app.clone();
    let state = app2.state::<ServerState>();
    let ip = state
        .preferred_ip
        .lock()
        .unwrap()
        .clone()
        .unwrap_or_else(pick_local_ip);
    let port = match port_opt {
        Some(p) => p,
        None => pick_port(DEFAULT_PORT).ok_or("8443–8453 端口均被占用")?,
    };
    let ips: Vec<String> = local_ipv4s();
    let cert = cert::generate_self_signed(&ips)?;

    let tls = axum_server::tls_rustls::RustlsConfig::from_der(vec![cert.cert_der], cert.key_der)
        .await
        .map_err(|e| format!("TLS 配置失败: {e}"))?;

    {
        let mut info = state.info.lock().unwrap();
        info.ips = local_ipv4s();
        info.ready = true;
        info.ip = ip.clone();
        info.port = port;
        info.url = format!("https://{ip}:{port}");
    }
    let info = snapshot_info(&state);
    let _ = app.emit("server-info", info.clone());
    println!("[LocalVox] 手机端访问地址: {}  匹配码: {}", info.url, info.pairing_code);

    let router = Router::new()
        .route("/ws", get(ws_handler))
        .fallback(static_handler)
        .with_state(app);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let handle = axum_server::Handle::new();
    let gen = {
        let mut srv = state.server.lock().unwrap();
        *srv = Some(handle.clone());
        state.server_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1
    };
    let res = axum_server::bind_rustls(addr, tls)
        .handle(handle.clone())
        .serve(router.into_make_service())
        .await
        .map_err(|e| format!("HTTPS 服务异常退出: {e}"));
    {
        // 仅当期间未被 set_local_ip 重建时才标记服务已停止
        let mut srv = state.server.lock().unwrap();
        if state.server_gen.load(std::sync::atomic::Ordering::SeqCst) == gen {
            *srv = None;
            state.info.lock().unwrap().ready = false;
        }
    }
    res
}

fn pick_port(start: u16) -> Option<u16> {
    (start..start + 10).find(|p| TcpListener::bind(("0.0.0.0", *p)).is_ok())
}

fn pick_local_ip() -> String {
    let mut best: Option<(i32, String)> = None;
    if let Ok(ifaces) = local_ip_address::list_afinet_netifas() {
        for (name, ip) in ifaces {
            let IpAddr::V4(v4) = ip else { continue };
            if v4.is_loopback() || v4.is_link_local() {
                continue;
            }
            let oct = v4.octets();
            // 198.18.0.0/15 为基准测试保留段（常见于代理 TUN 虚拟网卡），不可用于局域网访问
            if oct[0] == 198 && (oct[1] & 0xFE) == 18 {
                continue;
            }
            let mut score = 0;
            // 常见家用/办公路由器网段优先
            if oct[0] == 192 && oct[1] == 168 {
                score += 3;
            } else if oct[0] == 10 {
                score += 2;
            } else if oct[0] == 172 && (16..=31).contains(&oct[1]) {
                score += 1;
            }
            // 虚拟网卡降权
            let lower = name.to_lowercase();
            const VIRTUAL_HINTS: [&str; 12] = [
                "virtual", "vmware", "vethernet", "hyper-v", "wsl", "docker", "tap", "tun",
                "meta", "clash", "loopback", "bluetooth",
            ];
            if VIRTUAL_HINTS.iter().any(|h| lower.contains(h)) {
                score -= 5;
            }
            if best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
                best = Some((score, v4.to_string()));
            }
        }
    }
    if let Some((_, ip)) = best {
        return ip;
    }
    local_ip_address::local_ip()
        .ok()
        .map(|ip| ip.to_string())
        .unwrap_or_else(|| "127.0.0.1".to_string())
}

fn local_ipv4s() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(ip) = local_ip_address::local_ip() {
        if !ip.is_loopback() {
            out.push(ip.to_string());
        }
    }
    if let Ok(ifaces) = local_ip_address::list_afinet_netifas() {
        for (_, ip) in ifaces {
            if let IpAddr::V4(v4) = ip {
                if !v4.is_loopback() && !out.contains(&v4.to_string()) {
                    out.push(v4.to_string());
                }
            }
        }
    }
    if out.is_empty() {
        out.push(Ipv4Addr::LOCALHOST.to_string());
    }
    out
}

// ---------------- HTTP 静态资源 ----------------

fn mime_for(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

async fn static_handler(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    // 防目录穿越：仅允许纯相对路径
    if path.contains("..") {
        return StatusCode::NOT_FOUND.into_response();
    }
    let _ = PathBuf::from(path); // 路径合法性由 rust-embed 的 key 匹配保证
    match MobileAssets::get(path) {
        Some(asset) => {
            let cache = if path == "index.html" {
                "no-cache"
            } else {
                "public, max-age=31536000, immutable"
            };
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, HeaderValue::from_static(mime_for(path)))
                .header(header::CACHE_CONTROL, cache)
                .body(Body::from(asset.data))
                .unwrap()
        }
        None => match MobileAssets::get("index.html") {
            // SPA 回退
            Some(index) => Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"))
                .header(header::CACHE_CONTROL, "no-cache")
                .body(Body::from(index.data))
                .unwrap(),
            None => StatusCode::NOT_FOUND.into_response(),
        },
    }
}

// ---------------- WebSocket ----------------

async fn ws_handler(State(app): State<AppHandle>, ws: WebSocketUpgrade) -> Response {
    ws.max_frame_size(64 * 1024)
        .max_message_size(64 * 1024)
        .on_upgrade(move |socket| handle_socket(socket, app))
}

enum AuthResult {
    Ok(String),
    Err(&'static str, &'static str),
}

fn try_auth(p: &mut PairingState, code: Option<&str>, token: Option<&str>) -> AuthResult {
    // 1. sessionToken 静默重连
    if let (Some(tok), Some(active)) = (token, p.active_session_token.as_deref()) {
        if tok == active {
            return AuthResult::Ok(active.to_string());
        }
    }
    // 2. 冷却期
    if let Some(until) = p.lock_until {
        if Instant::now() < until {
            return AuthResult::Err("RATE_LIMITED", "尝试过于频繁，请 30 秒后再试");
        }
        p.lock_until = None;
        p.failed_attempts = 0;
    }
    // 3. 单设备独占：仅当已有手机在线时拒绝其他设备（旧手机离线后允许用正确匹配码重新配对）
    if p.mobile_tx.is_some() {
        return AuthResult::Err("BUSY", "当前已有设备连接");
    }
    // 4. 校验匹配码
    match code {
        Some(c) if !c.is_empty() && c == p.current_code => {
            let t = Uuid::new_v4().to_string();
            p.active_session_token = Some(t.clone());
            p.failed_attempts = 0;
            AuthResult::Ok(t)
        }
        _ => {
            p.failed_attempts += 1;
            if p.failed_attempts >= MAX_FAILED_ATTEMPTS {
                p.lock_until = Some(Instant::now() + LOCK_DURATION);
                p.failed_attempts = 0;
                AuthResult::Err("RATE_LIMITED", "尝试过于频繁，请 30 秒后再试")
            } else {
                AuthResult::Err("INVALID_CODE", "匹配码错误")
            }
        }
    }
}

async fn handle_socket(mut socket: WebSocket, app: AppHandle) {
    let state = app.state::<ServerState>();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let conn_id = {
        let mut p = state.pairing.lock().unwrap();
        p.next_mobile_id += 1;
        p.next_mobile_id
    };
    let mut authed = false;
    let auth_deadline = tokio::time::sleep(AUTH_TIMEOUT);
    tokio::pin!(auth_deadline);

    loop {
        tokio::select! {
            _ = &mut auth_deadline, if !authed => break,
            msg = socket.recv() => {
                let msg = match msg {
                    Some(Ok(m)) => m,
                    _ => break,
                };
                let text = match msg {
                    Message::Text(t) => t,
                    Message::Close(_) => break,
                    Message::Ping(p) => { let _ = socket.send(Message::Pong(p)).await; continue; }
                    _ => continue,
                };
                let parsed: serde_json::Value = match serde_json::from_str(&text) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let kind = parsed.get("type").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let payload = parsed.get("payload").cloned().unwrap_or(serde_json::Value::Null);

                if !authed {
                    if kind != "auth" {
                        continue;
                    }
                    let code = payload.get("code").and_then(|v| v.as_str()).map(|s| s.trim().to_string());
                    let token = payload.get("sessionToken").and_then(|v| v.as_str()).map(|s| s.to_string());
                    let result = {
                        let mut p = state.pairing.lock().unwrap();
                        try_auth(&mut p, code.as_deref(), token.as_deref())
                    };
                    match result {
                        AuthResult::Ok(token) => {
                            let vol = current_volume(&app);
                            let resp = serde_json::json!({
                                "type": "auth:ok",
                                "payload": {
                                    "sessionToken": token,
                                    "volume": vol.volume,
                                    "muted": vol.muted,
                                    "host": host_info(&state),
                                }
                            });
                            if socket.send(Message::Text(resp.to_string().into())).await.is_err() { break; }
                            {
                                let mut p = state.pairing.lock().unwrap();
                                // 顶替旧连接（同一手机重连时旧 socket 可能尚未关闭）
                                if let Some((_, old)) = p.mobile_tx.take() { let _ = old.send(r#"{"type":"kicked","payload":{"reason":"REPLACED"}}"#.to_string()); }
                                p.mobile_tx = Some((conn_id, tx.clone()));
                            }
                            authed = true;
                            auth_deadline.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(3600 * 24 * 365));
                            let _ = app.emit("mobile-paired", ());
                        }
                        AuthResult::Err(reason, message) => {
                            let resp = serde_json::json!({ "type": "auth:error", "payload": { "reason": reason, "message": message } });
                            if socket.send(Message::Text(resp.to_string().into())).await.is_err() { break; }
                            // 鉴权失败不保持长连接
                            let _ = socket.send(Message::Close(None)).await;
                            break;
                        }
                    }
                    continue;
                }

                match kind.as_str() {
                    "answer" | "ice-candidate" | "restart-request" => {
                        let fwd = serde_json::json!({ "type": kind, "payload": payload });
                        let _ = app.emit("signal-from-mobile", fwd);
                    }
                    "volume:set" => {
                        let vol = VolumeState {
                            volume: payload.get("volume").and_then(|v| v.as_u64()).unwrap_or(0).min(100) as u32,
                            muted: payload.get("muted").and_then(|v| v.as_bool()).unwrap_or(false),
                        };
                        if let Some(handle) = state.volume.get() {
                            handle.set(vol);
                            let _ = app.emit("volume-sync", vol);
                            broadcast_volume_sync(&state.pairing, vol);
                        }
                    }
                    _ => {}
                }
            }
            Some(m) = rx.recv(), if authed => {
                if socket.send(Message::Text(m.into())).await.is_err() { break; }
            }
        }
    }

    // 连接关闭：清理会话，但保留 active_session_token 以便静默重连
    let was_current = {
        let mut p = state.pairing.lock().unwrap();
        match &p.mobile_tx {
            Some((id, _)) if *id == conn_id => { p.mobile_tx = None; true }
            _ => false,
        }
    };
    if was_current {
        let _ = app.emit("mobile-disconnected", ());
    }
}
