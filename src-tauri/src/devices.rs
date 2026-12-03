//! VB-CABLE 虚拟声卡检测（Windows Core Audio：IMMDeviceEnumerator）
//!
//! 直接枚举系统处于“活跃”状态的渲染 / 捕获端点，不依赖浏览器权限与设备 label，
//! 作为前端 `enumerateDevices()` 检测结果的后端兜底，避免误报“未安装”。

use serde::Serialize;
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Media::Audio::{
    eCapture, eRender, EDataFlow, IMMDevice, IMMDeviceCollection, IMMDeviceEnumerator,
    DEVICE_STATE_ACTIVE, MMDeviceEnumerator,
};
use windows::Win32::System::Com::StructuredStorage::{PropVariantClear, PROPVARIANT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ,
};
use windows::Win32::System::Variant::VT_LPWSTR;

/// 设备名形如 "CABLE Input (VB-Audio Virtual Cable)" / "CABLE Output (VB-Audio Virtual Cable)"
const CABLE_INPUT: &str = "cable input";
const CABLE_OUTPUT: &str = "cable output";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CableStatus {
    /// 系统中同时存在 CABLE Input（渲染）与 CABLE Output（捕获）端点
    pub ready: bool,
    pub has_input: bool,
    pub has_output: bool,
    /// 当前活跃的渲染端点名称（诊断用）
    pub render_devices: Vec<String>,
    /// 当前活跃的捕获端点名称（诊断用）
    pub capture_devices: Vec<String>,
}

fn contains_ci(hay: &str, needle: &str) -> bool {
    hay.to_ascii_lowercase().contains(needle)
}

fn friendly_name(device: &IMMDevice) -> Option<String> {
    unsafe {
        let store = device.OpenPropertyStore(STGM_READ).ok()?;
        let mut value: PROPVARIANT = store.GetValue(&PKEY_Device_FriendlyName).ok()?;
        let inner = &value.Anonymous.Anonymous;
        let name = if inner.vt == VT_LPWSTR { inner.Anonymous.pwszVal.to_string().ok() } else { None };
        let _ = PropVariantClear(&mut value);
        name
    }
}

/// 枚举指定流向（渲染 / 捕获）的所有活跃端点友好名称
fn enum_active_endpoints(enumerator: &IMMDeviceEnumerator, flow: EDataFlow) -> Vec<String> {
    let collection: IMMDeviceCollection =
        match unsafe { enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE) } {
            Ok(c) => c,
            Err(_) => return Vec::new(),
        };
    let mut names = Vec::new();
    unsafe {
        let count = collection.GetCount().unwrap_or(0);
        for i in 0..count {
            if let Ok(device) = collection.Item(i) {
                if let Some(name) = friendly_name(&device) {
                    names.push(name);
                }
            }
        }
    }
    names
}

/// 前端检测的后端兜底：直接通过 Core Audio 枚举活跃端点，判断 VB-CABLE 是否安装
#[tauri::command]
pub fn check_virtual_cable() -> Result<CableStatus, String> {
    detect()
}

pub fn detect() -> Result<CableStatus, String> {
    unsafe {
        // 忽略初始化结果：线程可能已以其他模型初始化 COM，枚举仍可正常工作
        let inited = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
        let result = (|| {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                    .map_err(|e| format!("创建音频设备枚举器失败: {e}"))?;
            let render = enum_active_endpoints(&enumerator, eRender);
            let capture = enum_active_endpoints(&enumerator, eCapture);
            let has_input = render.iter().any(|n| contains_ci(n, CABLE_INPUT));
            let has_output = capture.iter().any(|n| contains_ci(n, CABLE_OUTPUT));
            Ok(CableStatus {
                ready: has_input && has_output,
                has_input,
                has_output,
                render_devices: render,
                capture_devices: capture,
            })
        })();
        if inited {
            CoUninitialize();
        }
        result
    }
}
