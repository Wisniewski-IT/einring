mod audio;
mod auth;
mod capture;
mod commands;
mod diarize;
mod models;
mod pipeline;
mod stt;

use std::sync::Mutex;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_http::init())
        .invoke_handler(tauri::generate_handler![
            auth::oidc_loopback_login,
            commands::transcribe_status,
            commands::transcribe_start,
            commands::transcribe_stop,
            commands::transcribe_retry,
            commands::transcribe_discard,
            commands::models_status,
            commands::models_download,
            commands::models_delete,
            commands::dictation_hotkey_get,
            commands::dictation_hotkey_set,
        ])
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let settings_path = data_dir.join("settings.json");
            let hotkey = commands::load_hotkey(&settings_path);
            // A conflicting global hotkey (already registered by another app)
            // must not keep the whole shell from starting — dictation just
            // stays unavailable until the user picks a free combo in settings.
            if let Err(e) = commands::register_hotkey(app.handle(), &hotkey) {
                log::warn!("dictation hotkey '{hotkey}' not registered: {e}");
                eprintln!("dictation hotkey '{hotkey}' not registered: {e}");
            }

            app.manage(commands::AppState {
                models: models::ModelManager::new(data_dir.join("models")),
                session: Mutex::new(None),
                pending: Mutex::new(None),
                processing: std::sync::atomic::AtomicBool::new(false),
                recognizer: Mutex::new(None),
                diarizer: Mutex::new(None),
                hotkey: Mutex::new(hotkey),
                settings_path,
                login_gen: std::sync::atomic::AtomicU64::new(0),
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
