mod pty;
mod runtime;
mod synthseg;
mod tissue;
mod validation;

use std::sync::Arc;

use runtime::RuntimeManager;
use tauri::Manager;

fn apply_window_chrome(window: &tauri::WebviewWindow) {
    let _ = window.set_decorations(true);
    // Follow the OS appearance for the native title bar (Windows personalization,
    // macOS appearance, desktop theme on Linux). The Adelpha UI stays dark via CSS.
    let _ = window.set_theme(None);
    #[cfg(target_os = "macos")]
    {
        let _ = window.set_title_bar_style(tauri::TitleBarStyle::Visible);
        let _ = window.set_title("Adelpha");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();

    let manager = RuntimeManager::new();
    tauri::Builder::default()
        .manage(manager.clone())
        .manage(pty::PtyState::new())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                apply_window_chrome(&window);
            }
            let handle = app.handle().clone();
            let mgr = manager.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(err) = mgr.start(&handle).await {
                    log::error!("python runtime failed: {err}");
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            synthseg::segment_anatomy,
            synthseg::check_synthseg,
            tissue::build_tissue_model,
            validation::reference_validation,
            runtime::runtime_status,
            runtime::runtime_restart,
            runtime::export_diagnostics,
            runtime::app_quit,
            runtime::google_api_key_status,
            runtime::set_google_api_key,
            runtime::clear_google_api_key,
            runtime::dtam_runtime_prefs,
            runtime::set_dtam_runtime_prefs,
            runtime::reveal_dtam_config_dir,
            runtime::mri_data_info,
            runtime::set_mri_data_dir,
            runtime::reveal_mri_data_dir,
            runtime::open_external_url,
            pty::terminal_start,
            pty::terminal_write,
            pty::terminal_resize,
            pty::terminal_dispose,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Adelpha")
        .run(|app_handle, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                if let Some(manager) = app_handle.try_state::<Arc<RuntimeManager>>() {
                    let mgr = manager.inner().clone();
                    let _ = std::thread::spawn(move || {
                        tauri::async_runtime::block_on(mgr.shutdown());
                    })
                    .join();
                }
            }
        });
}
