//! Windows 系统声音采集（WASAPI Loopback）
//!
//! WebView2 不支持 getDisplayMedia，因此由 Rust 端通过 WASAPI 环回采集默认渲染设备的
//! 系统混音，并以原始 PCM 块经 Tauri 二进制 Channel 推送到 WebView2，
//! 前端用 AudioBufferSourceNode 调度后经 MediaStreamAudioDestinationNode 进入 WebRTC。

use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;

use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use windows::Win32::Media::Audio::{
    eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDevice, IMMDeviceEnumerator,
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
    MMDeviceEnumerator,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureInfo {
    pub sample_rate: u32,
    pub channels: u16,
    pub bits_per_sample: u16,
    pub is_float: bool,
}

enum CaptureCommand {
    Start {
        channel: Channel<InvokeResponseBody>,
        reply: Sender<Result<CaptureInfo, String>>,
    },
    Stop {
        reply: Sender<()>,
    },
}

#[derive(Clone, Copy, PartialEq)]
struct Format {
    sample_rate: u32,
    channels: u16,
    block_align: u16,
    is_float: bool,
}

impl Format {
    fn info(self) -> CaptureInfo {
        CaptureInfo {
            sample_rate: self.sample_rate,
            channels: self.channels,
            bits_per_sample: self.block_align / self.channels.max(1) * 8,
            is_float: self.is_float,
        }
    }
}

struct Running {
    client: IAudioClient,
    capture: IAudioCaptureClient,
    channel: Channel<InvokeResponseBody>,
    format: Format,
    /// 合并缓冲：WASAPI 每 10ms 出一个包，直接经 IPC 逐包推送会产生大量小消息
    pending: Vec<u8>,
    pending_frames: u32,
}

/// 合并发送的时长（毫秒）。降低 IPC 消息频率，减少前端到达抖动
const BATCH_MS: u32 = 30;

pub struct CaptureHandle {
    tx: Sender<CaptureCommand>,
}

impl CaptureHandle {
    pub fn spawn() -> CaptureHandle {
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("localvox-capture".into())
            .spawn(move || capture_thread(rx))
            .expect("无法创建采集线程");
        CaptureHandle { tx }
    }

    pub fn start(&self, channel: Channel<InvokeResponseBody>) -> Result<CaptureInfo, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(CaptureCommand::Start { channel, reply: reply_tx })
            .map_err(|_| "采集线程不可用".to_string())?;
        reply_rx.recv_timeout(Duration::from_secs(5)).unwrap_or(Err("采集启动超时".into()))
    }

    pub fn stop(&self) {
        let (reply_tx, reply_rx) = mpsc::channel();
        if self.tx.send(CaptureCommand::Stop { reply: reply_tx }).is_ok() {
            let _ = reply_rx.recv_timeout(Duration::from_secs(2));
        }
    }
}

fn capture_thread(rx: Receiver<CaptureCommand>) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let mut running: Option<Running> = None;
    loop {
        match rx.recv_timeout(Duration::from_millis(10)) {
            Ok(CaptureCommand::Start { channel, reply }) => {
                if let Some(r) = running.take() {
                    unsafe {
                        let _ = r.client.Stop();
                    }
                }
                match start_loopback(channel) {
                    Ok(r) => {
                        let info = r.format.info();
                        running = Some(r);
                        let _ = reply.send(Ok(info));
                    }
                    Err(e) => {
                        let _ = reply.send(Err(e));
                    }
                }
            }
            Ok(CaptureCommand::Stop { reply }) => {
                if let Some(r) = running.take() {
                    unsafe {
                        let _ = r.client.Stop();
                    }
                }
                let _ = reply.send(());
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        if let Some(r) = running.as_mut() {
            if let Err(e) = pump(r) {
                eprintln!("[LocalVox] 系统音频采集中断: {e}");
                unsafe {
                    let _ = r.client.Stop();
                }
                running = None;
            }
        }
    }
    unsafe { CoUninitialize() };
}

/// KSDATAFORMAT_SUBTYPE_IEEE_FLOAT
const IEEE_FLOAT_GUID: windows::core::GUID = windows::core::GUID::from_u128(0x0000_0003_0000_0010_8000_00aa_0038_9b71);

fn start_loopback(channel: Channel<InvokeResponseBody>) -> Result<Running, String> {
    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(|e| format!("枚举音频设备失败: {e}"))?;
        let device: IMMDevice = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .map_err(|e| format!("未找到默认播放设备: {e}"))?;
        let client: IAudioClient = device
            .Activate(CLSCTX_ALL, None)
            .map_err(|e| format!("激活 IAudioClient 失败: {e}"))?;
        let fmt_ptr = client.GetMixFormat().map_err(|e| format!("获取混音格式失败: {e}"))?;
        if fmt_ptr.is_null() {
            return Err("混音格式为空".into());
        }
        let fmt = &*fmt_ptr;
        let tag = if fmt.wFormatTag == 0xFFFE {
            (*(fmt_ptr as *const windows::Win32::Media::Audio::WAVEFORMATEXTENSIBLE)).SubFormat
        } else {
            Default::default()
        };
        let extensible_float = fmt.wFormatTag == 0xFFFE
            && tag == IEEE_FLOAT_GUID;
        let is_float = fmt.wFormatTag == 3 || extensible_float;
        let fmtinfo = Format {
            sample_rate: fmt.nSamplesPerSec,
            channels: fmt.nChannels,
            block_align: fmt.nBlockAlign,
            is_float,
        };
        // 环回采集必须使用共享模式 + LOOPBACK 标志，并使用混音格式
        client
            .Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK,
                0,
                0,
                fmt_ptr,
                None,
            )
            .map_err(|e| format!("初始化环回采集失败: {e}"))?;
        let capture: IAudioCaptureClient = client
            .GetService()
            .map_err(|e| format!("获取 IAudioCaptureClient 失败: {e}"))?;
        client.Start().map_err(|e| format!("启动采集失败: {e}"))?;
        Ok(Running {
            client,
            capture,
            channel,
            format: fmtinfo,
            pending: Vec::new(),
            pending_frames: 0,
        })
    }
}

fn pump(r: &mut Running) -> Result<(), String> {
    unsafe {
        let mut packet = r.capture.GetNextPacketSize().map_err(|e| e.to_string())?;
        while packet > 0 {
            let mut data = std::ptr::null_mut();
            let mut frames = 0u32;
            let mut flags = 0u32;
            r.capture
                .GetBuffer(&mut data, &mut frames, &mut flags, None, None)
                .map_err(|e| e.to_string())?;
            let bytes = frames as usize * r.format.block_align as usize;
            if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null() {
                r.pending.resize(r.pending.len() + bytes, 0);
            } else {
                r.pending.extend_from_slice(std::slice::from_raw_parts(data, bytes));
            }
            r.pending_frames += frames;
            r.capture.ReleaseBuffer(frames).map_err(|e| e.to_string())?;
            // 合并到约 BATCH_MS 再推送，降低 IPC 频率与到达抖动
            if r.pending_frames * 1000 >= r.format.sample_rate * BATCH_MS {
                let chunk = std::mem::take(&mut r.pending);
                r.pending_frames = 0;
                r.channel
                    .send(InvokeResponseBody::Raw(chunk))
                    .map_err(|e| format!("推送音频块失败: {e}"))?;
            }
            packet = r.capture.GetNextPacketSize().map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}
