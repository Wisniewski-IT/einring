//! Capture session support: temp work dirs, WAV preparation, cleanup (T005, FR-002).

use crate::audio::{self, SourceKind};
use anyhow::{Context, Result};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

pub const MIXED_WAV: &str = "audio16k.wav";
const WORK_PREFIX: &str = "einring-capture-";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Meeting,
    Dictation,
}

impl Kind {
    pub fn sources(self) -> &'static [SourceKind] {
        match self {
            Kind::Meeting => &[SourceKind::Mic, SourceKind::Loopback],
            Kind::Dictation => &[SourceKind::Mic],
        }
    }

    pub fn needs_diarization(self) -> bool {
        matches!(self, Kind::Meeting)
    }
}

/// A running or finished capture session. Dropping it removes the work dir,
/// so temp audio is deleted on success, failure, and abort alike (FR-002).
pub struct Session {
    pub kind: Kind,
    pub work_dir: PathBuf,
    pub started: Instant,
    capture: Option<audio::AudioCapture>,
}

impl Session {
    pub fn start(kind: Kind) -> Result<Self> {
        let work_dir = fresh_work_dir()?;
        let capture = match audio::AudioCapture::start(kind.sources(), &work_dir) {
            Ok(c) => c,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&work_dir);
                return Err(e);
            }
        };
        Ok(Self {
            kind,
            work_dir,
            started: Instant::now(),
            capture: Some(capture),
        })
    }

    /// Stop the streams and finalize the WAV files.
    pub fn stop_recording(&mut self) -> Result<()> {
        if let Some(c) = self.capture.take() {
            c.finish()?;
        }
        Ok(())
    }

    /// Consume the session WITHOUT deleting the work dir — used to keep the
    /// prepared audio for a manual retry after a cloud STT failure (FR-012).
    /// The caller owns cleanup from here on.
    pub fn into_work_dir(self) -> PathBuf {
        let dir = self.work_dir.clone();
        std::mem::forget(self);
        dir
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.work_dir);
    }
}

/// Delete stale work dirs from crashed sessions, then create a fresh one.
fn fresh_work_dir() -> Result<PathBuf> {
    if let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with(WORK_PREFIX) && entry.path().is_dir() {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("{WORK_PREFIX}{millis}-{}", std::process::id()));
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// Mix the captured sources into a single 16 kHz mono WAV (`audio16k.wav`).
pub fn prepare_audio16k(dir: &Path, kind: Kind) -> Result<PathBuf> {
    let mic = read_wav_f32(&dir.join("mic.wav"))?;
    let out = dir.join(MIXED_WAV);
    if kind.needs_diarization() {
        let sys = read_wav_f32(&dir.join("system.wav"))?;
        let a = to_16k(&mic.0, mic.1 as i32);
        let b = to_16k(&sys.0, sys.1 as i32);
        let n = a.len().max(b.len());
        let mut mixed = vec![0f32; n];
        for i in 0..n {
            mixed[i] =
                (a.get(i).copied().unwrap_or(0.0) + b.get(i).copied().unwrap_or(0.0)) * 0.5;
        }
        write_wav_16k(&out, &mixed)
    } else {
        let s = to_16k(&mic.0, mic.1 as i32);
        write_wav_16k(&out, &s)
    }
    .map(|_| out)
}

/// Read a mono WAV written by `audio` back into f32 samples + sample rate.
pub fn read_wav_f32(path: &Path) -> Result<(Vec<f32>, u32)> {
    let mut reader = hound::WavReader::open(path)
        .with_context(|| format!("cannot open {}", path.display()))?;
    let spec = reader.spec();
    let rate = spec.sample_rate;
    let samples: Vec<f32> = match (spec.channels, spec.bits_per_sample, spec.sample_format) {
        (1, 16, hound::SampleFormat::Int) => reader
            .samples::<i16>()
            .map(|s| s.map(|v| v as f32 / i16::MAX as f32))
            .collect::<std::result::Result<_, _>>()?,
        (1, 32, hound::SampleFormat::Float) => {
            reader.samples::<f32>().collect::<std::result::Result<_, _>>()?
        }
        _ => anyhow::bail!("unsupported wav format {spec:?} in {}", path.display()),
    };
    Ok((samples, rate))
}

/// f32 samples of a 16 kHz mono WAV (used for diarization input).
pub fn wav_samples_16k(path: &Path) -> Result<Vec<f32>> {
    let (samples, rate) = read_wav_f32(path)?;
    Ok(to_16k(&samples, rate as i32))
}

fn to_16k(samples: &[f32], rate: i32) -> Vec<f32> {
    if rate == 16000 {
        return samples.to_vec();
    }
    match sherpa_onnx::LinearResampler::create(rate, 16000) {
        Some(r) => r.resample(samples, true),
        None => samples.to_vec(),
    }
}

fn write_wav_16k(path: &Path, samples: &[f32]) -> Result<()> {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec)?;
    for s in samples {
        w.write_sample((s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16)?;
    }
    w.finalize()?;
    Ok(())
}
