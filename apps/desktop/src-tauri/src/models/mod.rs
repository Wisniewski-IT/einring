//! Model manager (T009, NFR-004): downloads the sherpa-onnx ASR + diarization
//! models into the app data dir, verifies SHA-256 where published, extracts
//! tar.bz2 archives, and reports per-model status.

use anyhow::{Context, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

#[derive(Clone, Copy)]
pub struct ModelSpec {
    pub id: &'static str,
    pub url: &'static str,
    /// Published SHA-256 of the downloaded artifact; `None` = unverified upstream.
    pub sha256: Option<&'static str>,
    pub archive: bool,
}

pub const SPECS: &[ModelSpec] = &[
    ModelSpec {
        id: "asr-orukeet",
        url: "https://huggingface.co/oruk/orukeet/resolve/main/onnx/sherpa-onnx-orukeet-v0.1.0-int8.tar.bz2",
        sha256: Some("f9191f30178cc9122ce2f023bf9fefafc822028307b0efa4caff645ba3fe8d0a"),
        archive: true,
    },
    ModelSpec {
        id: "diarization-segmentation",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2",
        sha256: None,
        archive: true,
    },
    ModelSpec {
        id: "speaker-embedding",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx",
        sha256: Some("f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498"),
        archive: false,
    },
];

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ModelState {
    Ready,
    Missing,
    Downloading,
    Error,
}

#[derive(Clone, Debug, Serialize)]
pub struct ModelStatus {
    pub id: String,
    pub state: ModelState,
    pub bytes_done: u64,
    pub bytes_total: Option<u64>,
    pub error: Option<String>,
}

pub struct ModelManager {
    pub dir: PathBuf,
    progress: Mutex<HashMap<&'static str, (u64, Option<u64>)>>,
    downloading: Mutex<Vec<&'static str>>,
    errors: Mutex<HashMap<&'static str, String>>,
}

impl ModelManager {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            progress: Mutex::new(HashMap::new()),
            downloading: Mutex::new(Vec::new()),
            errors: Mutex::new(HashMap::new()),
        }
    }

    pub fn spec(id: &str) -> Option<&'static ModelSpec> {
        SPECS.iter().find(|s| s.id == id)
    }

    /// Directory that directly contains the model files for `id`.
    pub fn model_dir(&self, id: &str) -> PathBuf {
        self.dir.join(id)
    }

    pub fn is_ready(&self, id: &str) -> bool {
        self.model_dir(id).join(".complete").is_file()
    }

    /// Models required for a local pipeline run.
    pub fn required_for_diarization() -> &'static [&'static str] {
        &["asr-orukeet", "diarization-segmentation", "speaker-embedding"]
    }
    pub fn required_for_dictation() -> &'static [&'static str] {
        &["asr-orukeet"]
    }

    pub fn missing(&self, ids: &[&'static str]) -> Vec<&'static str> {
        ids.iter()
            .copied()
            .filter(|id| !self.is_ready(id))
            .collect()
    }

    pub fn status(&self) -> Vec<ModelStatus> {
        let progress = self.progress.lock().unwrap();
        let downloading: Vec<&str> = self.downloading.lock().unwrap().clone();
        let errors = self.errors.lock().unwrap();
        SPECS
            .iter()
            .map(|s| {
                let (bytes_done, bytes_total) = progress.get(s.id).copied().unwrap_or((0, None));
                let state = if self.is_ready(s.id) {
                    ModelState::Ready
                } else if downloading.contains(&s.id) {
                    ModelState::Downloading
                } else if errors.contains_key(s.id) {
                    ModelState::Error
                } else {
                    ModelState::Missing
                };
                ModelStatus {
                    id: s.id.to_string(),
                    state,
                    bytes_done,
                    bytes_total,
                    error: errors.get(s.id).cloned(),
                }
            })
            .collect()
    }

    /// Download every missing model sequentially. `on_progress(id, done, total)`
    /// fires per 1 MiB chunk.
    pub fn download_missing(
        &self,
        on_progress: &dyn Fn(&str, u64, Option<u64>),
    ) -> Result<()> {
        for spec in SPECS {
            if self.is_ready(spec.id) {
                continue;
            }
            self.download_one(spec, on_progress)
                .map_err(|e| anyhow::anyhow!("{}: {e}", spec.id))?;
        }
        Ok(())
    }

    pub fn download_one(
        &self,
        spec: &ModelSpec,
        on_progress: &dyn Fn(&str, u64, Option<u64>),
    ) -> Result<()> {
        {
            self.downloading.lock().unwrap().push(spec.id);
            self.errors.lock().unwrap().remove(spec.id);
        }
        let result = self.download_inner(spec, on_progress);
        self.downloading.lock().unwrap().retain(|id| *id != spec.id);
        if let Err(e) = &result {
            self.errors
                .lock()
                .unwrap()
                .insert(spec.id, format!("{e:#}"));
        }
        result
    }

    fn download_inner(
        &self,
        spec: &ModelSpec,
        on_progress: &dyn Fn(&str, u64, Option<u64>),
    ) -> Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        let tmp = self.dir.join(format!("{}.part", spec.id));
        let dest_dir = self.model_dir(spec.id);

        let agent = ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(30)))
            .timeout_global(None)
            .build()
            .new_agent();
        let mut res = agent
            .get(spec.url)
            .call()
            .with_context(|| format!("GET {}", spec.url))?;
        let total = res
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok());

        let mut file = File::create(&tmp)?;
        let mut hasher = Sha256::new();
        let mut downloaded = 0u64;
        let mut buf = vec![0u8; 1024 * 1024];
        let mut reader = res.body_mut().with_config().limit(u64::MAX).reader();
        loop {
            use std::io::Read;
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            file.write_all(&buf[..n])?;
            hasher.update(&buf[..n]);
            downloaded += n as u64;
            self.progress
                .lock()
                .unwrap()
                .insert(spec.id, (downloaded, total));
            on_progress(spec.id, downloaded, total);
        }
        file.flush()?;
        drop(file);

        if let Some(expected) = spec.sha256 {
            let actual = hex_lower(&hasher.finalize());
            if actual != expected {
                let _ = std::fs::remove_file(&tmp);
                anyhow::bail!("sha256 mismatch: expected {expected}, got {actual}");
            }
        }

        if spec.archive {
            extract_tar_bz2(&tmp, &dest_dir)?;
        } else {
            std::fs::create_dir_all(&dest_dir)?;
            let name = spec
                .url
                .rsplit('/')
                .next()
                .unwrap_or("model.bin");
            std::fs::rename(&tmp, dest_dir.join(name))
                .or_else(|_| {
                    std::fs::copy(&tmp, dest_dir.join(name)).map(|_| {
                        let _ = std::fs::remove_file(&tmp);
                    })
                })?;
        }
        let _ = std::fs::remove_file(&tmp);
        std::fs::write(dest_dir.join(".complete"), "")?;
        Ok(())
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        let dir = self.model_dir(id);
        if dir.exists() {
            std::fs::remove_dir_all(&dir)?;
        }
        self.progress.lock().unwrap().remove(id);
        self.errors.lock().unwrap().remove(id);
        Ok(())
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Unpack a .tar.bz2 into `dest`, then flatten a single top-level directory
/// so model files sit directly in `dest`.
fn extract_tar_bz2(archive: &Path, dest: &Path) -> Result<()> {
    std::fs::create_dir_all(dest)?;
    let file = File::open(archive)?;
    let decoder = bzip2::read::BzDecoder::new(file);
    let mut tar = tar::Archive::new(decoder);
    tar.unpack(dest)?;
    flatten_single_dir(dest)
}

fn flatten_single_dir(dir: &Path) -> Result<()> {
    let entries: Vec<PathBuf> = std::fs::read_dir(dir)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.file_name().map(|n| n != ".complete").unwrap_or(true))
        .collect();
    if entries.len() == 1 && entries[0].is_dir() {
        let inner = entries[0].clone();
        for child in std::fs::read_dir(&inner)? {
            let child = child?.path();
            let target = dir.join(child.file_name().unwrap());
            std::fs::rename(&child, &target)
                .or_else(|_| std::fs::copy(&child, &target).map(|_| {
                    let _ = std::fs::remove_file(&child);
                }))?;
        }
        std::fs::remove_dir(&inner)?;
    }
    Ok(())
}
