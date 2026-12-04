# AGENTS.md — LocalVox AI 协作指南

本文件面向所有在本仓库工作的 AI 编码代理（CodeBuddy / Claude Code / Codex / Gemini 等）。请先完整阅读本文件再开始改动。

## 1. 项目速览

LocalVox：Windows 10 局域网实时音频桥接桌面软件（Tauri v2 + Rust + Vue 3 + TypeScript + WebRTC + Windows COM/WASAPI）。手机浏览器输入 4 位匹配码后通过 WebRTC 与电脑建立 P2P 连接，实现系统声音下行、手机麦克风上行（经 VB-CABLE 虚拟声卡）与远程音量控制。

- 产品需求：`01_LocalVox_产品需求说明文档_PRD.md`
- 技术架构：`02_LocalVox_技术架构与开发文档.md`
- 质量验收：`03_LocalVox_质量验收与测试文档_QA.md`
- **以上三份内部文档仅保存在本地，已在 `.gitignore` 中排除，禁止 `git add` / 提交 / 推送到 GitHub。**
- 说明文档：`README.md`（英文）/ `README-CN.md`（中文）——两者需同步更新

## 2. 必须遵守的工作流规则

1. **每一次改动都要提交 git。** 完成代码修改并通过验证后，立即 `git add` + `git commit`，不要把改动留在工作区。一个逻辑改动一个提交，提交信息使用 Conventional Commits 前缀（`feat:` / `fix:` / `docs:` / `refactor:` / `chore:` / `test:`），中英文均可，但要说明“改了什么、为什么”。
2. **推送到 GitHub 时必须同步发布安装包。** 只要执行 `git push`，就必须：
   - 重新执行 `npm run tauri build` 生成最新安装包 `src-tauri/target/release/bundle/nsis/LocalVox_<版本>_x64-setup.exe`；
   - 打 tag（`v<版本>`，与 `package.json` / `src-tauri/Cargo.toml` / `src-tauri/tauri.conf.json` 中的版本一致）；
   - 创建/更新 GitHub Release，上传**两个文件**：安装包 `src-tauri/target/release/bundle/nsis/LocalVox_<版本>_x64-setup.exe` 和免安装版（将 `src-tauri/target/release/local-vox.exe` 复制为 `LocalVox_<版本>_x64-portable.exe`），并附**详细说明**（新功能、修复、已知问题、安装与升级步骤、两个文件的 SHA-256）。
3. **不要提交构建产物到仓库**：`node_modules/`、`dist/`、`dist-mobile/`、`src-tauri/target/` 已在 `.gitignore`；安装包只通过 Release 附件分发。
4. **保持文档同步**：行为变更需同步更新 README.md 与 README-CN.md；技术偏差（例如 WebView2 不支持 `getDisplayMedia` 而改用 WASAPI Loopback）必须写入 README 的“差异说明”。

## 3. 开发环境（本机）

- Rust 工具链安装在 `E:\devsoftware`，运行 cargo / tauri 前需设置：

```powershell
$env:CARGO_HOME = 'E:\devsoftware\cargo'
$env:RUSTUP_HOME = 'E:\devsoftware\rustup'
$env:Path = "E:\devsoftware\cargo\bin;$env:Path"
```

- 前端：Node 20+，`npm install`。构建：`npm run typecheck`、`npm run build`、`npm run tauri build`。
- 若从 IDE 内嵌终端启动应用出现窗口空白，用 `scripts/launch.sh` 以干净环境启动（宿主 IDE 的 `CHROME_*` 等环境变量会干扰 WebView2 渲染进程）。

## 4. 代码结构与关键约束

```
src/desktop/     桌面端控制台（App.vue、webrtcHost.ts：WebRTC、WASAPI PCM 调度、电平表）
src/mobile/      手机端（App.vue、webrtcClient.ts、keepAlive.ts：WakeLock + 静音循环 + MediaSession）
src/shared/      protocol.ts 共享协议类型
src-tauri/src/   lib.rs / server.rs / volume.rs / capture.rs / cert.rs
scripts/         gen-icons.mjs（图标）、qa-protocol.mjs（协议验收）、launch.sh、qa-runtime.sh
```

- **单端口 HTTPS + WSS 同源**：手机页面与 `/ws` 必须挂在同一 IP:端口（默认 8443），不可拆分端口。
- **鉴权规则**：4 位数字码；连续 5 次错误冷却 30 秒；在线时拒绝其他设备（BUSY）；`sessionToken` 用于静默重连，仅在桌面端刷新匹配码/断开时作废。
- **系统音频**：WebView2 不支持 `getDisplayMedia`，采集必须走 `capture.rs` 的 WASAPI Loopback → Tauri 二进制 Channel → 前端 `AudioBufferSourceNode` 调度；采样率/声道数从 MixFormat 动态获取；后端按约 30ms 合并后再经 Channel 推送（降低 IPC 抖动）；前端以 100ms 提前量调度，积压 > 250ms 时只丢弃最旧的未调度块，禁止硬停已排期节点（会产生爆音）。
- **手机端播放**：必须用原生 `<audio>` 播放电脑音频，禁止用 `AudioContext`（锁屏后会被系统掐断）。
- **主音量**：`volume.rs` 专用 COM 线程 + 500ms 轮询，变更同时广播桌面 `volume-sync` 事件与手机 `volume:sync` 消息。
- **视觉规范**：明亮中性色（`#F8FAFC` / `#FFFFFF` / `#0F172A` / `#E2E8F0` / `#2563EB`），严禁暗黑紫青霓虹配色。

## 5. 验证清单（每次改动后）

1. `npx vue-tsc --noEmit` 通过。
2. `cargo check`（在 `src-tauri/`）无 error / warning。
3. 涉及协议/服务的改动：运行应用后执行 `node scripts/qa-protocol.mjs wss://127.0.0.1:8443/ws <匹配码>`，全部 PASS。
4. 涉及 UI 的改动：说明无法在本环境自动验证的部分，提示用户在桌面人工验收（参见 QA 文档 TC-01 ~ TC-14）。
5. 完成后提交 git；如需推送，按第 2 条发布 Release。

## 6. 发布流程（推送 GitHub）

```bash
# 1) 构建安装包
npm run tauri build
# 2) 提交并打 tag
git add -A && git commit -m "feat: ..." && git tag vX.Y.Z
# 3) 推送
git push -u origin main --tags
# 4) 创建 Release 并上传两个文件（有 gh 时）
cp src-tauri/target/release/local-vox.exe src-tauri/target/release/LocalVox_X.Y.Z_x64-portable.exe
gh release create vX.Y.Z src-tauri/target/release/bundle/nsis/LocalVox_X.Y.Z_x64-setup.exe src-tauri/target/release/LocalVox_X.Y.Z_x64-portable.exe --title "LocalVox vX.Y.Z" --notes-file docs/releases/X.Y.Z.md
# 没有 gh 时使用 GitHub REST API：POST /repos/{owner}/{repo}/releases，然后 POST 到 uploads_url 上传资产。
```

Release 说明必须包含：版本、安装包与免安装版文件名、新功能、修复项、已知问题/待人工验收项、安装与升级步骤、两个文件的 SHA-256 校验值。
