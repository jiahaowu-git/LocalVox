# LocalVox

**LocalVox** is a lightweight LAN real-time audio bridge and control app for Windows 10. Open the app, enter the **4-digit pairing code** shown on the desktop in your phone browser, and the phone becomes a full-duplex headset for your PC over a low-latency WebRTC peer-to-peer connection — plus a remote control for the Windows master volume.

- The internal PRD / architecture / QA documents are kept locally and are **not** part of this repository.
- [中文说明](README-CN.md)
- Agent / AI contributor guide: [AGENTS.md](AGENTS.md)

## Features

| Area | What it does |
| --- | --- |
| Zero-config pairing | Detects LAN IPv4, starts an embedded single-port HTTPS + WSS server, generates a 4-digit code and self-signed certificate (IP SAN) on launch. |
| PC audio → phone (downlink) | Captures Windows system audio via WASAPI loopback and streams Opus stereo to the phone. |
| Phone mic → PC (uplink) | Phone microphone arrives on the PC and is routed to the `VB-CABLE Input` virtual device, so any app (WeChat, Teams, Discord, OBS…) can use it as a system microphone. |
| Remote volume control | Phone slider / mute controls the Windows master volume; PC-side changes sync back within 1 s (500 ms polling + WebRTC DataChannel). |
| Keep-alive on phone | Wake Lock + silent audio loop + Media Session so audio keeps flowing with the screen locked or the app in the background; silent reconnect via `sessionToken`. |
| Security | 4-digit code auth, 5 wrong attempts → 30 s lockout, single-device exclusivity, tray minimise on close. |

## Tech Stack

Tauri v2 · Rust · Vue 3 · TypeScript · Vite · WebRTC · Windows COM / WASAPI (`windows` crate) · `npm`.

```
├── index.html / mobile.html         # desktop / mobile entry pages
├── src/desktop/                     # desktop console (App.vue, webrtcHost.ts)
├── src/mobile/                      # phone web client (App.vue, webrtcClient.ts, keepAlive.ts)
├── src/shared/protocol.ts           # shared protocol types
├── src-tauri/src/
│   ├── lib.rs                       # Tauri commands, tray, close-to-tray
│   ├── server.rs                    # single-port HTTPS static + WSS signalling, pairing auth
│   ├── volume.rs                    # IAudioEndpointVolume master volume + 500 ms polling
│   ├── capture.rs                   # WASAPI loopback capture → binary IPC channel
│   └── cert.rs                      # self-signed TLS cert with LAN IPv4 SANs
└── scripts/                         # icon generator, protocol QA, clean-env launcher
```

> **Note on system-audio capture:** WebView2 does not implement `getDisplayMedia`, so the desktop captures system audio in Rust via WASAPI loopback (`AUDCLNT_STREAMFLAGS_LOOPBACK`) and feeds raw PCM to the WebView through a Tauri binary channel; the web layer schedules it with `AudioBufferSourceNode` into WebRTC (no AEC/NS/AGC). Chunks are batched to ~30 ms before the channel and scheduled with a 100 ms lead; a backlog over 250 ms only drops the oldest unscheduled data instead of stopping playing nodes (hard resets caused periodic clicks on the phone). See README-CN.md for details.

## Getting Started

### Prerequisites

- Windows 10 1903+, WebView2 runtime (pre-installed on modern Windows 10/11)
- Node.js 20+ and npm
- Rust stable (`x86_64-pc-windows-msvc`) and Visual Studio 2022 Build Tools (MSVC + Windows SDK)
- Optional but required for phone-microphone input: [VB-CABLE](https://vb-audio.com/Cable/) virtual audio device

### Build

```bash
npm install
npm run typecheck          # vue-tsc
npm run build              # desktop → dist/, mobile → dist-mobile/
npm run tauri dev          # development
npm run tauri build        # installer: src-tauri/target/release/bundle/nsis/LocalVox_<ver>_x64-setup.exe
```

### Use

1. Launch LocalVox. The window shows the phone URL `https://<LAN-IP>:8443`, the 4-digit code and VB-CABLE status. Use the IP dropdown next to the title if you have several network adapters.
2. On the phone (same Wi-Fi), open the URL, tap “Proceed” to trust the self-signed certificate, and enter the code.
3. Click **开启系统音频共享** (or enable *auto-share on pairing*). No system capture dialog is needed.
4. Select `CABLE Output` as the microphone in any PC app to use the phone's mic.

VB-CABLE detection is double-checked: the desktop first briefly requests microphone access so WebView2 exposes real device labels for `enumerateDevices()` / `setSinkId()` (the stream is released immediately), and the Rust backend independently enumerates active render/capture endpoints through Windows Core Audio (`IMMDeviceEnumerator`). Either hit marks VB-CABLE as ready, so a denied permission no longer shows “未安装” for an installed driver.

The system volume also applies to what the phone hears: WASAPI loopback captures audio *before* the master volume, so the desktop inserts a gain node on the downlink that follows master volume/mute (perceptual curve). Sliding the phone's volume slider therefore changes both the PC speakers and the downlink level.

After pairing, the phone shows a control panel with the LocalVox brand, the connected PC (name + address, sent by the desktop on successful auth), RTT, audio-link state, session time, the master-volume slider/mute and live mic / PC-audio status. The control DataChannel is created by the desktop before the first offer, so RTT and the DataChannel volume sync actually work.

If the PC goes away (closed, asleep), the phone shows a prominent “与电脑的连接已断开” card with **立即重试** / **重新配对**, dims the volume controls and freezes the session timer while it retries automatically. After about 50 s (12 attempts with back-off) it gives up and returns to the pairing page with an explicit message; a rejected reconnect token returns immediately.

Closing the window minimises to the system tray and keeps the bridge alive; right-click the tray icon to show the window or quit.

## Protocol QA (automated)

Troubleshooting: if the phone stays on “正在连接电脑…” (the pairing code has not been acknowledged yet), the WebSocket to the PC is blocked on the phone side — disable proxy/VPN apps on the phone, use Chrome/Safari/Edge and accept the self-signed certificate. The phone now gives up after 10 s with an explicit message instead of spinning forever.

With the desktop app running:

```bash
node scripts/qa-protocol.mjs wss://127.0.0.1:8443/ws <pairing-code>
```

Covers: wrong code, 5-strike lockout, lockout-expiry, token issuance, single-device exclusivity, `volume:set` → `volume:sync`, silent reconnect with `sessionToken`.

## Releases

Each GitHub release carries two files: the NSIS installer (`LocalVox_x.y.z_x64-setup.exe`) and a portable, no-install executable (`LocalVox_x.y.z_x64-portable.exe`), plus detailed release notes. Download them from the [Releases](https://github.com/jahaowu-git/LocalVox/releases) page.

## Contributing (AI agents included)

See [AGENTS.md](AGENTS.md). In short: every change must be committed to git; when pushing to GitHub, also publish the latest installer to the GitHub release with detailed notes.
