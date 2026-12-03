//! Windows 10 系统主音量读写（IAudioEndpointVolume COM 接口）
//!
//! 所有 COM 调用集中在一条专用线程中执行（COINIT_MULTITHREADED），
//! 该线程同时承担 500ms 轮询：检测系统音量/静音变化后广播 `volume:sync`。

use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Emitter};
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
use windows::Win32::Media::Audio::{
    eConsole, eRender, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
};

use crate::server::{broadcast_volume_sync, PairingState};

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct VolumeState {
    pub volume: u32,
    pub muted: bool,
}

pub enum VolumeCommand {
    Get { reply: Sender<VolumeState> },
    Set { state: VolumeState, reply: Sender<()> },
}

pub struct VolumeHandle {
    tx: Sender<VolumeCommand>,
}

impl VolumeHandle {
    /// 在专用线程上初始化 COM 并获取默认渲染设备的主音量端点
    pub fn spawn(app: AppHandle, pairing: Arc<Mutex<PairingState>>) -> VolumeHandle {
        let (tx, rx) = mpsc::channel::<VolumeCommand>();
        std::thread::Builder::new()
            .name("localvox-volume".into())
            .spawn(move || volume_thread(app, pairing, rx))
            .expect("无法创建音量线程");
        VolumeHandle { tx }
    }

    pub fn get(&self) -> Option<VolumeState> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(VolumeCommand::Get { reply: reply_tx })
            .ok()?;
        reply_rx.recv_timeout(Duration::from_secs(1)).ok()
    }

    pub fn set(&self, state: VolumeState) -> bool {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(VolumeCommand::Set {
                state,
                reply: reply_tx,
            })
            .is_ok()
            && reply_rx.recv_timeout(Duration::from_secs(1)).is_ok()
    }
}

/// 轮询间隔（毫秒）
const POLL_INTERVAL: Duration = Duration::from_millis(500);

fn volume_thread(
    app: AppHandle,
    pairing: Arc<Mutex<PairingState>>,
    rx: Receiver<VolumeCommand>,
) {
    unsafe {
        // COM 初始化（MTA）
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let mut endpoint = open_default_endpoint();
    if endpoint.is_none() {
        eprintln!("[LocalVox] 未找到默认音频渲染设备，系统音量控制不可用");
    }
    // 轮询循环
    let mut last: Option<VolumeState> = None;
    loop {
        // recv_timeout 同时充当轮询节拍
        match rx.recv_timeout(POLL_INTERVAL) {
            Ok(VolumeCommand::Get { reply }) => {
                if let Ok(state) = read_state(endpoint.as_ref()) {
                    let _ = reply.send(state);
                }
            }
            Ok(VolumeCommand::Set { state, reply }) => {
                if let Some(ep) = endpoint.as_ref() {
                    let _ = apply_state(ep, state);
                }
                let _ = reply.send(());
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        if endpoint.is_none() {
            endpoint = open_default_endpoint();
        }
        if let Ok(state) = read_state(endpoint.as_ref()) {
            if last != Some(state) {
                last = Some(state);
                let _ = app.emit("volume-sync", state);
                broadcast_volume_sync(&pairing, state);
            }
        }
    }
    unsafe { CoUninitialize() };
}

fn open_default_endpoint() -> Option<IAudioEndpointVolume> {
    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
        let device: IMMDevice = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .ok()?;
        device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None).ok()
    }
}

fn read_state(endpoint: Option<&IAudioEndpointVolume>) -> Result<VolumeState, ()> {
    let ep = endpoint.ok_or(())?;
    unsafe {
        let scalar = ep.GetMasterVolumeLevelScalar().map_err(|_| ())?;
        let muted = ep.GetMute().map_err(|_| ())?;
        Ok(VolumeState {
            volume: (scalar.clamp(0.0, 1.0) * 100.0).round() as u32,
            muted: muted.as_bool(),
        })
    }
}

fn apply_state(ep: &IAudioEndpointVolume, state: VolumeState) -> Result<(), ()> {
    unsafe {
        let level = state.volume.min(100) as f32 / 100.0;
        ep.SetMasterVolumeLevelScalar(level, std::ptr::null())
            .map_err(|_| ())?;
        ep.SetMute(state.muted, std::ptr::null())
            .map_err(|_| ())?;
    }
    Ok(())
}
