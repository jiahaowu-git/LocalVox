# LocalVox

局域网实时音频桥接与控制桌面软件（Windows 10）：手机浏览器输入 **4 位匹配码** 即可与电脑建立 WebRTC 点对点连接，把手机变成电脑的全双工耳麦，并远程控制电脑主音量。

- English README: [README.md](README.md)
- AI 协作指南：[AGENTS.md](AGENTS.md)
- GitHub Releases（安装包与免安装版下载）：https://github.com/jahaowu-git/LocalVox/releases

- 产品需求 / 技术架构 / 质量验收三份内部文档仅保存在本地，**不纳入版本库**。

## 技术栈

Tauri v2 + Rust + Vue 3 + TypeScript + Vite + WebRTC + Windows COM Audio API（`npm` 管理前端依赖）。

## 目录结构

```
├── index.html / mobile.html         # 桌面端 / 手机端入口
├── src/desktop/                     # 桌面端控制台（App.vue、webrtcHost.ts）
├── src/mobile/                      # 手机端 Web 客户端（App.vue、webrtcClient.ts、keepAlive.ts）
├── src/shared/protocol.ts           # 共享协议类型
├── src-tauri/                       # Rust 后端
│   └── src/
│       ├── lib.rs                   # Tauri 命令注册、托盘、窗口关闭最小化
│       ├── server.rs                # 单端口 HTTPS 静态资源 + WSS 信令、匹配码鉴权
│       ├── volume.rs                # IAudioEndpointVolume 主音量读写 + 500ms 轮询
│       ├── capture.rs               # WASAPI Loopback 系统声音采集 + 二进制 Channel 推流
│       └── cert.rs                  # 自签名 TLS 证书（局域网 IPv4 SAN）
└── scripts/                         # 图标生成、协议自动化验收脚本
```

## 开发与构建

环境要求：Node.js 20+、Rust stable（`x86_64-pc-windows-msvc`）、Visual Studio 2022 Build Tools（含 MSVC 与 Windows SDK）、WebView2 运行时。

```bash
npm install
npm run typecheck        # vue-tsc 类型检查
npm run build            # 构建桌面端 dist/ 与手机端 dist-mobile/
npm run tauri dev        # 开发态运行
npm run tauri build      # 生成安装包 src-tauri/target/release/bundle/nsis/LocalVox_x.y.z_x64-setup.exe
```

本机 Rust 工具链位于 `E:\devsoftware`，运行 cargo/tauri 前需设置：

```powershell
$env:CARGO_HOME = 'E:\devsoftware\cargo'
$env:RUSTUP_HOME = 'E:\devsoftware\rustup'
$env:Path = "E:\devsoftware\cargo\bin;$env:Path"
```

## 使用步骤

1. 安装 [VB-CABLE](https://vb-audio.com/Cable/) 虚拟声卡并重启电脑（手机麦克风作为系统麦克风的前提）。
2. 启动 LocalVox，主界面显示手机访问地址 `https://<局域网IP>:8443` 与 4 位匹配码。
3. 手机连接同一 Wi-Fi，浏览器打开该地址，点击“继续访问”信任自签名证书，输入匹配码。
4. 桌面端点击“开启系统音频共享”（Rust 端通过 WASAPI 环回采集系统声音，无需系统弹窗）。
5. 第三方软件（微信/会议/OBS）中选择麦克风 `CABLE Output` 即可使用手机人声。

VB-CABLE 检测为双重校验：桌面端先短暂申请麦克风权限，让 WebView2 为 `enumerateDevices()` / `setSinkId()` 暴露真实设备名（拿到流后立即释放）；Rust 后端同时通过 Windows Core Audio（`IMMDeviceEnumerator`）枚举活跃的渲染/捕获端点。任一命中即判定 VB-CABLE 已就绪，即使权限被拒绝也不会把已安装的驱动误报为“未安装”。

系统主音量同样作用于手机听到的声音：WASAPI 环回采集的是主音量*之前*的数据，桌面端在下行链路上插入跟随主音量/静音的增益节点（感知曲线），因此用手机调音量时，电脑扬声器与下行响度会同步变化。

配对成功后手机端显示控制面板：LocalVox 品牌栏、已连接的电脑（名称 + 地址，由桌面端在鉴权成功时下发）、延迟、音频链路状态、已连接时长、电脑主音量条与静音、手机麦克风 / 电脑声音实时状态。控制用 DataChannel 由桌面端在首个 offer 之前创建，延迟显示与 DataChannel 音量同步由此生效。

电脑端关闭或休眠后，手机端会显示醒目的“与电脑的连接已断开”提示卡（含**立即重试** / **重新配对**），置灰音量控件并冻结已连接时长，同时在后台自动重连；约 50 秒（退避重试 12 次）后仍连不上则回到匹配码输入页并明确提示，重连令牌被拒时立即返回。

关闭窗口将最小化到系统托盘保持音频桥接；右键托盘图标可“显示主界面”或“彻底退出”。

## 与技术文档的差异说明

- **系统音频采集**：WebView2 不支持 `getDisplayMedia`，因此 PC 端系统声音改由 Rust `capture.rs` 通过 WASAPI Loopback（`AUDCLNT_STREAMFLAGS_LOOPBACK`）采集默认渲染设备的 48kHz 混音，以原始 PCM 经 Tauri 二进制 Channel 推送至 WebView2，由 `webrtcHost.ts` 用 `AudioBufferSourceNode` 调度后进入 WebRTC。不做 AEC/NS/AGC，保持高保真。
- **音频自动采集**：不再需要“系统弹窗勾选同时共享系统音频”这一步。

## 协议自动化验收

常见问题：手机一直停在“正在连接电脑…”（匹配码尚未被电脑确认），说明手机到电脑的 WebSocket 被手机侧拦截——请关闭手机上的代理 / VPN 类应用，使用 Chrome / Safari / Edge 并点击“继续访问”信任自签名证书。手机端现在会在 10 秒后超时并给出明确提示，不再无限转圈。

桌面端运行时执行（匹配码见桌面界面；开发态 `cargo run` 控制台也会打印）：

```bash
node scripts/qa-protocol.mjs wss://127.0.0.1:8443/ws <匹配码>
```

`scripts/launch.sh [debug|release]` 可在命令行以干净环境启动应用（从某些 IDE/终端继承的 `CHROME_*` 等环境变量可能导致 WebView2 渲染进程无法启动）。
