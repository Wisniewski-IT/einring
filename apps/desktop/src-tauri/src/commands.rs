//! Tauri commands + events for the transcribe module (T010, FR-007/FR-009/FR-011).

use crate::capture::{Kind, Session, MIXED_WAV};
use crate::diarize::Diarizer;
use crate::models::{self, ModelManager, ModelStatus};
use crate::pipeline::{self, Backend, Outcome, PreparedAudio, Progress};
use crate::stt::{cloud::CloudStt, LocalSherpa, SpeechToText};
use anyhow::Context;
use serde::Serialize;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

pub struct AppState {
    pub models: ModelManager,
    pub session: Mutex<Option<ActiveSession>>,
    /// Prepared audio kept for a manual retry after a failed transcription
    /// (FR-012); deleted on retry success, discard, or the next recording.
    pub pending: Mutex<Option<PendingAudio>>,
    /// `true` while a captured session is being transcribed/diarized.
    pub processing: AtomicBool,
    pub recognizer: Mutex<Option<LocalSherpa>>,
    pub diarizer: Mutex<Option<Diarizer>>,
    pub hotkey: Mutex<String>,
    pub settings_path: PathBuf,
    /// Generation counter for OIDC loopback logins: a new attempt supersedes
    /// any still-blocked earlier one so the port is freed for the retry.
    pub login_gen: AtomicU64,
}

/// Audio that failed transcription and awaits a manual retry/discard decision.
pub struct PendingAudio {
    pub work_dir: PathBuf,
    pub prepared: PreparedAudio,
}

pub struct ActiveSession {
    pub session: Session,
    pub backend: Backend,
    pub bff_url: Option<String>,
    pub access_token: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Status {
    pub meeting: bool,
    pub dictation: bool,
    pub processing: bool,
    /// A failed session's audio is retained for manual retry (FR-012).
    pub pending_retry: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct StartResult {
    pub kind: Kind,
}

fn status_of(state: &AppState) -> Status {
    let session = state.session.lock().unwrap();
    Status {
        meeting: session
            .as_ref()
            .map(|s| s.session.kind == Kind::Meeting)
            .unwrap_or(false),
        dictation: session
            .as_ref()
            .map(|s| s.session.kind == Kind::Dictation)
            .unwrap_or(false),
        processing: state.processing.load(Ordering::SeqCst),
        pending_retry: state.pending.lock().unwrap().is_some(),
    }
}

#[tauri::command]
pub fn transcribe_status(state: State<'_, AppState>) -> Status {
    status_of(&state)
}

#[tauri::command]
pub fn transcribe_start(
    state: State<'_, AppState>,
    kind: String,
    backend: String,
    bff_url: Option<String>,
    access_token: Option<String>,
) -> Result<StartResult, String> {
    let kind = match kind.as_str() {
        "meeting" => Kind::Meeting,
        "dictation" => Kind::Dictation,
        _ => return Err("kind must be 'meeting' or 'dictation'".into()),
    };
    let backend = match backend.as_str() {
        "local" => Backend::Local,
        "cloud" => Backend::Cloud,
        _ => return Err("backend must be 'local' or 'cloud'".into()),
    };

    {
        let guard = state.session.lock().unwrap();
        if let Some(active) = guard.as_ref() {
            if kind == Kind::Dictation && active.session.kind == Kind::Meeting {
                return Err("meeting_active".into());
            }
            return Err("busy".into());
        }
        if state.processing.load(Ordering::SeqCst) {
            return Err("busy".into());
        }
    }

    if backend == Backend::Local {
        let required: &[&'static str] = if kind.needs_diarization() {
            models::ModelManager::required_for_diarization()
        } else {
            models::ModelManager::required_for_dictation()
        };
        let missing = state.models.missing(required);
        if !missing.is_empty() {
            return Err(format!("models_missing:{}", missing.join(",")));
        }
    } else if bff_url.is_none() || access_token.is_none() {
        return Err("cloud backend requires bff_url and access_token".into());
    }

    let session = Session::start(kind).map_err(|e| format!("capture start failed: {e:#}"))?;
    // A new recording supersedes any retained failed audio (FR-012 cleanup).
    if let Some(old) = state.pending.lock().unwrap().take() {
        let _ = std::fs::remove_dir_all(&old.work_dir);
    }
    *state.session.lock().unwrap() = Some(ActiveSession {
        session,
        backend,
        bff_url,
        access_token,
    });
    Ok(StartResult { kind })
}

#[tauri::command]
pub async fn transcribe_stop(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Outcome, String> {
    let active = state
        .session
        .lock()
        .unwrap()
        .take()
        .ok_or_else(|| "no active recording".to_string())?;
    state.processing.store(true, Ordering::SeqCst);

    let app2 = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let outcome = run_pipeline(&app2, active);
        app2
            .state::<AppState>()
            .processing
            .store(false, Ordering::SeqCst);
        outcome
    })
    .await
    .map_err(|e| format!("pipeline task failed: {e}"))?;

    result.map_err(|e| format!("{e:#}"))
}

fn run_pipeline(app: &AppHandle, mut active: ActiveSession) -> anyhow::Result<Outcome> {
    let emit = |p: Progress| {
        let _ = app.emit("transcribe://progress", p);
    };

    let state = app.state::<AppState>();
    let needs_diarization = active.session.kind.needs_diarization();

    // Create the heavy native objects lazily, then hold the mutex guards for
    // the whole pipeline run so the borrows below stay valid.
    {
        let mut guard = state.recognizer.lock().unwrap();
        if guard.is_none() && active.backend == Backend::Local {
            let dir = state.models.model_dir("asr-orukeet");
            *guard = Some(LocalSherpa::new(&dir)?);
        }
    }
    if needs_diarization {
        let mut guard = state.diarizer.lock().unwrap();
        if guard.is_none() {
            let seg_dir = state.models.model_dir("diarization-segmentation");
            let emb = state
                .models
                .model_dir("speaker-embedding")
                .join("3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx");
            *guard = Some(Diarizer::new(&seg_dir, &emb)?);
        }
    }

    let recognizer_guard = state.recognizer.lock().unwrap();
    let diarizer_guard = if needs_diarization {
        Some(state.diarizer.lock().unwrap())
    } else {
        None
    };

    let cloud_stt;
    let stt: &dyn SpeechToText = match active.backend {
        Backend::Local => recognizer_guard
            .as_ref()
            .context("local STT model not loaded")?,
        Backend::Cloud => {
            cloud_stt = CloudStt::new(
                active.bff_url.as_deref().unwrap_or_default(),
                active.access_token.as_deref().unwrap_or_default(),
            );
            &cloud_stt
        }
    };
    let diarizer: Option<&Diarizer> = diarizer_guard
        .as_ref()
        .map(|g| g.as_ref())
        .flatten();

    match pipeline::run(&mut active.session, stt, active.backend, diarizer, &emit) {
        Ok(outcome) => Ok(outcome),
        Err(e) => {
            // Keep the prepared audio for a manual retry (FR-012); it is
            // deleted on retry success, explicit discard, or next start.
            let wav = active.session.work_dir.join(MIXED_WAV);
            if wav.is_file() {
                let prepared = PreparedAudio {
                    wav,
                    kind: active.session.kind,
                    duration_ms: active.session.started.elapsed().as_millis() as i64,
                };
                let work_dir = active.session.into_work_dir();
                *state.pending.lock().unwrap() = Some(PendingAudio { work_dir, prepared });
            }
            Err(e)
        }
    }
}

/// Manually retry a failed transcription — optionally switching backend
/// (FR-012). The retained audio is deleted on success; on another failure it
/// stays pending for a further retry or `transcribe_discard`.
#[tauri::command]
pub async fn transcribe_retry(
    app: AppHandle,
    backend: String,
    bff_url: Option<String>,
    access_token: Option<String>,
) -> Result<Outcome, String> {
    let pending = app
        .state::<AppState>()
        .pending
        .lock()
        .unwrap()
        .take()
        .ok_or_else(|| "nothing to retry".to_string())?;
    let backend = match backend.as_str() {
        "local" => Backend::Local,
        "cloud" => Backend::Cloud,
        _ => {
            // Put it back — bad input must not lose the audio.
            *app.state::<AppState>().pending.lock().unwrap() = Some(pending);
            return Err("backend must be 'local' or 'cloud'".into());
        }
    };
    if backend == Backend::Cloud && (bff_url.is_none() || access_token.is_none()) {
        *app.state::<AppState>().pending.lock().unwrap() = Some(pending);
        return Err("cloud backend requires bff_url and access_token".into());
    }
    if backend == Backend::Local {
        let state = app.state::<AppState>();
        let required: &[&'static str] = if pending.prepared.kind.needs_diarization() {
            models::ModelManager::required_for_diarization()
        } else {
            models::ModelManager::required_for_dictation()
        };
        let missing = state.models.missing(required);
        if !missing.is_empty() {
            *state.pending.lock().unwrap() = Some(pending);
            return Err(format!("models_missing:{}", missing.join(",")));
        }
    }

    app.state::<AppState>()
        .processing
        .store(true, Ordering::SeqCst);
    let app2 = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let outcome = retry_pipeline(
            &app2,
            pending,
            backend,
            bff_url,
            access_token,
        );
        app2
            .state::<AppState>()
            .processing
            .store(false, Ordering::SeqCst);
        outcome
    })
    .await
    .map_err(|e| format!("retry task failed: {e}"))?;

    result.map_err(|e| format!("{e:#}"))
}

fn retry_pipeline(
    app: &AppHandle,
    pending: PendingAudio,
    backend: Backend,
    bff_url: Option<String>,
    access_token: Option<String>,
) -> anyhow::Result<Outcome> {
    let emit = |p: Progress| {
        let _ = app.emit("transcribe://progress", p);
    };
    let state = app.state::<AppState>();
    let needs_diarization = pending.prepared.kind.needs_diarization();

    {
        let mut guard = state.recognizer.lock().unwrap();
        if guard.is_none() && backend == Backend::Local {
            let dir = state.models.model_dir("asr-orukeet");
            *guard = Some(LocalSherpa::new(&dir)?);
        }
    }
    if needs_diarization {
        let mut guard = state.diarizer.lock().unwrap();
        if guard.is_none() {
            let seg_dir = state.models.model_dir("diarization-segmentation");
            let emb = state
                .models
                .model_dir("speaker-embedding")
                .join("3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx");
            *guard = Some(Diarizer::new(&seg_dir, &emb)?);
        }
    }

    let recognizer_guard = state.recognizer.lock().unwrap();
    let diarizer_guard = if needs_diarization {
        Some(state.diarizer.lock().unwrap())
    } else {
        None
    };

    let cloud_stt;
    let stt: &dyn SpeechToText = match backend {
        Backend::Local => recognizer_guard
            .as_ref()
            .context("local STT model not loaded")?,
        Backend::Cloud => {
            cloud_stt = CloudStt::new(
                bff_url.as_deref().unwrap_or_default(),
                access_token.as_deref().unwrap_or_default(),
            );
            &cloud_stt
        }
    };
    let diarizer: Option<&Diarizer> = diarizer_guard
        .as_ref()
        .map(|g| g.as_ref())
        .flatten();

    match pipeline::process(&pending.prepared, stt, backend, diarizer, &emit) {
        Ok(outcome) => {
            let _ = std::fs::remove_dir_all(&pending.work_dir);
            Ok(outcome)
        }
        Err(e) => {
            *state.pending.lock().unwrap() = Some(pending);
            Err(e)
        }
    }
}

/// Delete the retained failed audio without transcribing it (FR-012/FR-002).
#[tauri::command]
pub fn transcribe_discard(app: AppHandle) -> Result<(), String> {
    if let Some(pending) = app.state::<AppState>().pending.lock().unwrap().take() {
        std::fs::remove_dir_all(&pending.work_dir).map_err(|e| format!("{e}"))?;
    }
    Ok(())
}

// --- models ---

#[tauri::command]
pub fn models_status(state: State<'_, AppState>) -> Vec<ModelStatus> {
    state.models.status()
}

#[tauri::command]
pub async fn models_download(app: AppHandle) -> Result<Vec<ModelStatus>, String> {
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let manager = &app2.state::<AppState>().models;
        let emit_app = app2.clone();
        manager
            .download_missing(&move |id, done, total| {
                let _ = emit_app.emit(
                    "models://progress",
                    serde_json::json!({ "id": id, "done": done, "total": total }),
                );
            })
            .map_err(|e| format!("{e:#}"))?;
        Ok::<_, String>(manager.status())
    })
    .await
    .map_err(|e| format!("download task failed: {e}"))?
}

#[tauri::command]
pub fn models_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    if models::ModelManager::spec(&id).is_none() {
        return Err(format!("unknown model id: {id}"));
    }
    state
        .models
        .delete(&id)
        .map_err(|e| format!("{e:#}"))
}

// --- dictation hotkey ---

pub const DEFAULT_HOTKEY: &str = "Ctrl+Shift+Space";
const HOTKEY_EVENT: &str = "transcribe://dictation-hotkey";

pub fn load_hotkey(path: &PathBuf) -> String {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.get("dictationHotkey")?.as_str().map(String::from))
        .unwrap_or_else(|| DEFAULT_HOTKEY.to_string())
}

fn save_hotkey(path: &PathBuf, accel: &str) {
    let _ = std::fs::write(
        path,
        serde_json::json!({ "dictationHotkey": accel }).to_string(),
    );
}

pub fn register_hotkey(app: &AppHandle, accel: &str) -> Result<(), String> {
    let shortcut = Shortcut::from_str(accel).map_err(|e| format!("invalid hotkey '{accel}': {e}"))?;
    app.global_shortcut()
        .on_shortcut(shortcut, |app, _shortcut, event| {
            use tauri_plugin_global_shortcut::ShortcutState;
            if event.state() == ShortcutState::Pressed {
                let _ = app.emit(HOTKEY_EVENT, ());
            }
        })
        .map_err(|e| format!("failed to register hotkey: {e}"))
}

#[tauri::command]
pub fn dictation_hotkey_get(state: State<'_, AppState>) -> String {
    state.hotkey.lock().unwrap().clone()
}

#[tauri::command]
pub fn dictation_hotkey_set(
    app: AppHandle,
    state: State<'_, AppState>,
    accel: String,
) -> Result<(), String> {
    // Validate before touching the registered shortcut.
    Shortcut::from_str(&accel).map_err(|e| format!("invalid hotkey '{accel}': {e}"))?;
    let old = state.hotkey.lock().unwrap().clone();
    if old != accel {
        if let Ok(old_sc) = Shortcut::from_str(&old) {
            let _ = app.global_shortcut().unregister(old_sc);
        }
        register_hotkey(&app, &accel)?;
        *state.hotkey.lock().unwrap() = accel.clone();
        save_hotkey(&state.settings_path, &accel);
    }
    Ok(())
}
