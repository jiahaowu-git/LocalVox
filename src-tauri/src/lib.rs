mod capture;
mod cert;
mod devices;
mod server;
mod volume;

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WindowEvent,
};

use server::ServerState;

static CLOSE_HINT_SHOWN: AtomicBool = AtomicBool::new(false);

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示主界面", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "彻底退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;

    let icon_bytes = include_bytes!("../icons/32x32.png");
    let icon = tauri::image::Image::from_bytes(icon_bytes)?;

    TrayIconBuilder::with_id("main")
        .menu(&menu)
        .icon(icon)
        .tooltip("LocalVox 正在后台运行")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_main_window(app),
            "quit" => {
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    std::panic::set_hook(Box::new(|info| {
        eprintln!("[LocalVox] 线程崩溃: {info}");
    }));
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(ServerState::default())
        .invoke_handler(tauri::generate_handler![
            server::get_server_info,
            server::refresh_pairing_code,
            server::disconnect_mobile,
            server::send_signal_to_mobile,
            server::get_volume,
            server::set_volume,
            server::start_capture,
            server::list_local_ips,
            server::set_local_ip,
            server::open_download_page,
            server::stop_capture,
            devices::check_virtual_cable,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            // 系统主音量：COM 工作线程 + 500ms 轮询
            let state = handle.state::<ServerState>();
            let pairing = state.pairing.clone();
            let volume_handle = volume::VolumeHandle::spawn(handle.clone(), pairing);
            let _ = state.volume.set(volume_handle);
            // 系统声音环回采集线程
            let _ = state.capture.set(capture::CaptureHandle::spawn());
            // 单端口 HTTPS + WSS 服务
            server::spawn_server(handle.clone());
            // 系统托盘
            setup_tray(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // 关闭按钮 → 最小化到托盘而非退出
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let app = window.app_handle().clone();
                let first = !CLOSE_HINT_SHOWN.swap(true, Ordering::SeqCst);
                let _ = window.hide();
                if first {
                    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                    app.dialog()
                        .message("LocalVox 已最小化到系统托盘，音频桥接将继续运行。\n右键托盘图标可选择“显示主界面”或“彻底退出”。")
                        .title("LocalVox")
                        .kind(MessageDialogKind::Info)
                        .buttons(tauri_plugin_dialog::MessageDialogButtons::Ok)
                        .show(|_| {});
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("LocalVox 启动失败");
}
