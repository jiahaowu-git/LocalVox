# LocalVox — 技术架构与开发实施文档

> **项目英文名**：`LocalVox`（仓库与包名：`local-vox` / 桌面安装包：`LocalVox.exe` / 应用标识：`com.localvox.desktop`）  
> **技术选型**：Tauri v2 + Rust + Vue 3 + TypeScript + WebRTC + Windows COM Audio API  
> **面向对象**：AI Coding Agent 及全栈开发工程师

---

## 1. 技术栈与依赖选型

* **桌面应用框架**：Tauri v2（`tauri` 2.x + `@tauri-apps/api` 2.x），使用 `npm` 管理前端依赖。
* **前端技术栈**：Vue 3 + TypeScript + Vite（配置多入口打包：`desktop` 桌面端控制台打入 `dist/`，`mobile` 手机端网页打入 `dist-mobile/` 并由 Rust 二进制文件内嵌托管）。
* **Rust 核心 Crates（`src-tauri/Cargo.toml`）**：
  * `axum` + `axum-server`（启用 `tls-rustls` feature）：单端口同时托管手机端静态资源（HTTPS）与信令/控制通道（WSS）。
  * `tokio` + `axum::extract::ws`：异步 WebSocket 房间与鉴权管理。
  * `rcgen`：启动时动态生成包含本机局域网 IPv4 SAN（Subject Alternative Name）的自签名 TLS 证书。
  * `local-ip-address`：自动识别本机局域网物理网卡 IPv4 地址。
  * `rust-embed`：将编译好的 `dist-mobile/` 静态文件直接嵌入 `LocalVox.exe`，实现单文件绿色运行。
  * `windows`（启用 `Win32_Media_Audio`, `Win32_Media_Audio_Endpoints`, `Win32_System_Com`）：原生读取/设置 Win10 系统主音量与静音状态。
  * `rand`：生成 4 位安全随机匹配码。
  * `uuid`：生成断线重连鉴权令牌 `sessionToken`。

---

## 2. 工程目录结构规范

    local-vox/
    ├── package.json                     # 前端依赖与构建脚本 (build:mobile, build:desktop, tauri dev/build)
    ├── vite.config.ts                   # 多页面配置：输出桌面端 dist/ 与手机端 dist-mobile/
    ├── index.html                       # 桌面端 Tauri WebView2 入口页面
    ├── mobile.html                      # 手机端 Web 客户端入口页面
    ├── src/                             # 前端源码 (Vue 3 + TypeScript)
    │   ├── desktop/                     # 桌面端控制台 UI 与逻辑
    │   │   ├── App.vue                  # 主界面（地址、4位匹配码、驱动状态、电平条、共享按钮）
    │   │   └── webrtcHost.ts            # PC 端 RTCPeerConnection、getDisplayMedia、setSinkId 绑定
    │   └── mobile/                      # 手机端 Web UI 与逻辑
    │       ├── App.vue                  # 4位匹配码输入页 + 音量控制与连接状态面板
    │       ├── webrtcClient.ts          # 手机端 RTCPeerConnection、麦克风推流、DataChannel 音量指令
    │       └── keepAlive.ts             # WakeLock + 静音 Audio Loop + MediaSession + 断线重连
    └── src-tauri/                       # Tauri v2 Rust 后端
        ├── Cargo.toml                   # Rust 依赖配置
        ├── tauri.conf.json              # productName: "LocalVox", identifier: "com.localvox.desktop"
        └── src/
            ├── main.rs                  # 程序入口
            ├── lib.rs                   # Tauri 命令注册、托盘初始化、后台服务拉起
            ├── server.rs                # 单端口 HTTPS 静态资源 + WSS 信令服务、4位匹配码校验
            ├── volume.rs                # Windows COM IAudioEndpointVolume 主音量读写与轮询同步
            └── cert.rs                  # 自签名 TLS 证书动态生成（绑定局域网 IP）

---

## 3. 核心网络与音频架构设计

### 3.1 单端口 HTTPS + WSS 同源架构（关键设计）
手机浏览器访问局域网自签名 HTTPS 站点时，用户只需在首次打开网页时点击一次“继续访问（信任证书）”。**必须将手机端静态网页（HTTPS）和 WebSocket 信令（WSS）挂载在同一个 IP 和同一个端口（如 `[https://192.168.1.105:8443](https://192.168.1.105:8443)` 与 `wss://192.168.1.105:8443/ws`）下**。若 WSS 使用独立端口，iOS Safari 和 Android Chrome 会因第二端口未显式确认证书而直接拦截 WebSocket 连接。

### 3.2 端到端数据流向图

    ┌─────────────────────────────────────── Windows 10 (LocalVox 桌面应用) ────────────────────────────────────┐
    │                                                                                                           │
    │  [Tauri WebView2 控制台] ◄══════ Tauri IPC (invoke / emit) ══════► [Rust 嵌入式核心]                    │
    │     │               ▲                                                 │           │                       │
    │     │ (1)捕获系统音  │ (4)手机人声输出                                  │           ├─► [Win10 主音量 COM]  │
    │     ▼               │    setSinkId("CABLE Input")                     │           │                       │
    │  getDisplayMedia    │                                                 │     [Axum HTTPS + WSS :8443]      │
    │     │               ▼                                                 │     - 托管 dist-mobile/           │
    │     │        [VB-CABLE 虚拟声卡] ──► 微信/会议/游戏麦克风               │     - 校验 4 位匹配码             │
    │     │                                                                 │     - 转发 SDP / ICE / 音量指令   │
    └─────┼───────────────┼─────────────────────────────────────────────────┼───────────┼───────────────────────┘
          │               ▲                                                 ▲           │
          │ WebRTC 下行   │ WebRTC 上行                                     │ WSS 信令  │ HTTPS 页面
          │ (Opus 立体声) │ (Opus 人声)                                     │ & 控制    │
          ▼               │                                                 ▼           ▼
    ┌───────────────────────────────────────── 手机浏览器 (Safari / Chrome) ────────────────────────────────────┐
    │  [原生 <audio> 播放]   [getUserMedia 麦克风]            [4位匹配码登录] + [音量滑块] + [三重保活引擎]      │
    └───────────────────────────────────────────────────────────────────────────────────────────────────────────┘

---

## 4. 通信与鉴权协议规范（JSON Schema）

### 4.1 Tauri IPC 接口（桌面端 WebView2 $\leftrightarrow$ Rust 后端）
* **Command `get_server_info()`**：返回 `{ url: "[https://192.168.1.105:8443](https://192.168.1.105:8443)", ip: "192.168.1.105", port: 8443, pairingCode: "4829", isPaired: false }`。
* **Command `refresh_pairing_code()`**：断开现有手机连接（如有），生成新的 4 位匹配码并返回新码。
* **Command `disconnect_mobile()`**：主动踢出当前连接的手机端并通知重置状态。
* **Command `send_signal_to_mobile(message: String)`**：WebView2 将生成的 WebRTC `offer` / `ice-candidate` 交给 Rust，由 Rust 通过 WSS 转发给已鉴权的手机端。
* **Event `mobile-paired` / `mobile-disconnected`**：Rust 通知 WebView2 手机已通过 4 位码校验（触发 WebView2 发起 `createOffer`）或已断开。
* **Event `signal-from-mobile`**：Rust 将手机发来的 `answer` / `ice-candidate` 转发给 WebView2。
* **Event `volume-sync`**：Rust 检测到系统音量变化时推送 `{ volume: number, muted: boolean }` 给 WebView2 界面同步展示。

### 4.2 手机端 WSS 信令与控制协议（`wss://<IP>:8443/ws`）
* **步骤 1：匹配码鉴权（连接后首条消息必须为 `auth`）**
  * 手机发送：

        { "type": "auth", "payload": { "code": "4829", "sessionToken": "可选-断线重连令牌" } }

  * Rust 校验成功返回（同时生成本次配对的 `sessionToken` 下发给手机存入 `sessionStorage`，用于锁屏断线静默重连）：

        { "type": "auth:ok", "payload": { "sessionToken": "uuid-v4-string", "volume": 60, "muted": false } }

  * Rust 校验失败返回：

        { "type": "auth:error", "payload": { "reason": "INVALID_CODE", "message": "匹配码错误" } }
        // 或 "BUSY" (已有其他手机正在连接) / "RATE_LIMITED" (尝试过于频繁)

* **步骤 2：WebRTC 协商（鉴权通过后放行）**
  * `{ "type": "offer" | "answer" | "ice-candidate", "payload": { ... } }`
* **步骤 3：音量控制（同时走 WebRTC `DataChannel` 与 WSS 双通道互备）**
  * 手机调节音量：`{ "type": "volume:set", "payload": { "volume": 75, "muted": false } }`
  * 电脑同步状态：`{ "type": "volume:sync", "payload": { "volume": 75, "muted": false } }`

---

## 5. 关键模块开发细节与防坑指南

### 5.1 Rust 端 4 位匹配码与重连机制 (`src-tauri/src/server.rs`)
* 生成 4 位数字码：`rand::thread_rng().gen_range(1000..=9999).to_string()`，存储在全局线程安全状态 `Arc<Mutex<PairingState>>` 中。
* `PairingState` 包含：`current_code: String`、`active_session_token: Option<String>`、`failed_attempts: u8`、`lock_until: Option<Instant>`。
* **无缝重连设计**：手机首次输入 4 位码通过后，服务端颁发 `sessionToken` 并记录为 `active_session_token`，手机将其保存在 `sessionStorage` 中。当手机锁屏或 Wi-Fi 波动导致 WebSocket 断开重连时，手机自动携带 `sessionToken` 发送 `auth` 消息，服务端比对一致直接放行，**无需用户在手机锁屏唤醒后重新输入 4 位数字**；只有当桌面端点击“刷新匹配码”或“断开设备”时，`active_session_token` 才会被清空作废。

### 5.2 Rust 端 Windows 10 主音量控制 (`src-tauri/src/volume.rs`)
* 在独立线程或异步任务中初始化 COM（`CoInitializeEx(None, COINIT_MULTITHREADED)`），通过 `IMMDeviceEnumerator::GetDefaultAudioEndpoint(eRender, eConsole)` 获取默认渲染设备，激活 `IAudioEndpointVolume`。
* 实现 `get_master_volume() -> (u32, bool)` 与 `set_master_volume(level: u32, muted: Option<bool>)`。
* 启动后台轮询任务（每 `500ms` 检查一次当前系统音量与静音状态），若数值发生变化，同时向已连接的手机 WSS 和桌面端 WebView2 广播 `volume:sync`。

### 5.3 桌面端 WebView2 音频捕获与虚拟声卡路由 (`src/desktop/webrtcHost.ts`)
* **自动匹配 `VB-CABLE`**：
  * 调用 `navigator.mediaDevices.enumerateDevices()` 查找 `kind === 'audiooutput'` 且 `label` 包含 `"CABLE Input"` 的设备。
  * 将接收手机麦克风流的 `<audio id="remoteMicAudio">` 元素绑定 `await audioEl.setSinkId(cableInputId)`。若未安装 `VB-CABLE`，界面顶部展示清晰的警告横幅并提供驱动说明。
* **高保真系统声音捕获**：

      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 2,
          sampleRate: 48000
        }
      });
      stream.getVideoTracks().forEach(t => t.stop()); // 立即释放视频轨
      const audioTrack = stream.getAudioTracks()[0];
      if (!audioTrack) throw new Error('未捕获到系统声音，请在弹窗中勾选“共享系统音频”');

* **实时音量电平表（VU Meter）**：使用 `AnalyserNode` 分别分析“电脑输出音频轨”和“手机输入音频轨”的 RMS 音量，驱动桌面端 UI 的绿色动态音量条，让用户直观确认双端声音是否正常传输。

### 5.4 手机端三重长效保活机制 (`src/mobile/keepAlive.ts`)
1. **防自动息屏（Screen Wake Lock API）**：在用户点击“连接”按钮（用户手势上下文内）调用 `navigator.wakeLock.request('screen')`；监听 `visibilitychange` 事件，页面切回前台时自动重新申请。
2. **锁屏后台进程保活（Silent Audio Loop + Media Session）**：
   * 播放一段内联 Base64 编码的 1 秒极低音量静音 WAV 音频（`<audio loop playsinline>`），防止用户按电源键锁屏后浏览器进程被 iOS/Android 冻结。
   * 设置 `navigator.mediaSession.metadata = new MediaMetadata({ title: 'LocalVox 无线耳麦运行中', artist: 'LocalVox Audio Bridge' })`，在锁屏界面驻留媒体控制卡片。
   * **禁止使用 `AudioContext` 播放电脑传来的声音**：必须直接将 `pc.ontrack` 拿到的 `MediaStream` 赋值给原生 `<audio autoplay playsinline>` 标签，否则锁屏后声音会被系统掐断。
3. **ICE Restart 与信令自愈**：监听 `pc.oniceconnectionstatechange === 'disconnected' | 'failed'`，自动通知桌面端发起带 `{ iceRestart: true }` 的新 Offer；WSS 断开后使用 `sessionStorage` 中的 `sessionToken` 自动重连。
