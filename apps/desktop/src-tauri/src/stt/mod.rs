//! Speech-to-text backends (T006/T007): local sherpa-onnx (Orukeet) and the
//! cloud proxy through the BFF (`POST /api/transcribe/stt`).

pub mod cloud;

use anyhow::{Context, Result};
use serde::Serialize;
use sherpa_onnx::{
    OfflineRecognizer, OfflineRecognizerConfig, OfflineTransducerModelConfig, Wave,
};
use std::path::Path;

#[derive(Clone, Debug, Serialize)]
pub struct TimedToken {
    pub text: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct SttSegment {
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct SttOutput {
    pub text: String,
    pub lang: Option<String>,
    /// True when token or segment timestamps are available for alignment.
    pub timed: bool,
    pub tokens: Vec<TimedToken>,
    pub segments: Vec<SttSegment>,
}

pub trait SpeechToText: Send {
    fn transcribe(&self, wav_16k: &Path) -> Result<SttOutput>;
}

/// On-device STT via sherpa-onnx `OfflineRecognizer` with the Orukeet
/// (nemo_transducer) INT8 model — 25 European languages, 16 kHz/128-dim frontend.
pub struct LocalSherpa {
    recognizer: OfflineRecognizer,
}

impl LocalSherpa {
    /// `model_dir` must contain encoder/decoder/joiner `*.int8.onnx` + `tokens.txt`.
    pub fn new(model_dir: &Path) -> Result<Self> {
        let p = |name: &str| model_dir.join(name).to_string_lossy().to_string();
        let mut config = OfflineRecognizerConfig::default();
        config.feat_config.feature_dim = 128;
        config.model_config.transducer = OfflineTransducerModelConfig {
            encoder: Some(p("encoder.int8.onnx")),
            decoder: Some(p("decoder.int8.onnx")),
            joiner: Some(p("joiner.int8.onnx")),
        };
        config.model_config.tokens = Some(p("tokens.txt"));
        config.model_config.model_type = Some("nemo_transducer".into());
        config.model_config.num_threads = 4;
        config.model_config.provider = Some("cpu".into());
        let recognizer = OfflineRecognizer::create(&config)
            .context("failed to create sherpa-onnx recognizer (Orukeet model)")?;
        Ok(Self { recognizer })
    }

}

impl SpeechToText for LocalSherpa {
    fn transcribe(&self, wav_16k: &Path) -> Result<SttOutput> {
        let wave = Wave::read(&wav_16k.to_string_lossy())
            .with_context(|| format!("cannot read {}", wav_16k.display()))?;
        let stream = self.recognizer.create_stream();
        stream.accept_waveform(wave.sample_rate(), wave.samples());
        self.recognizer.decode(&stream);
        let result = stream
            .get_result()
            .context("sherpa-onnx returned no recognition result")?;
        Ok(output_from_result(&result))
    }
}

fn output_from_result(result: &sherpa_onnx::OfflineRecognizerResult) -> SttOutput {
    let lang = if result.lang.is_empty() {
        None
    } else {
        Some(result.lang.clone())
    };
    let mut tokens = Vec::new();
    if let Some(ts) = &result.timestamps {
        for (i, tok) in result.tokens.iter().enumerate() {
            let start_ms = (ts.get(i).copied().unwrap_or(0.0) * 1000.0) as i64;
            let end_ms = result
                .durations
                .as_ref()
                .and_then(|d| d.get(i))
                .map(|d| start_ms + (*d * 1000.0) as i64)
                .or_else(|| {
                    result
                        .timestamps
                        .as_ref()
                        .and_then(|t| t.get(i + 1))
                        .map(|n| (*n * 1000.0) as i64)
                })
                .unwrap_or(start_ms);
            tokens.push(TimedToken {
                text: tok.clone(),
                start_ms,
                end_ms: end_ms.max(start_ms),
            });
        }
    }
    let timed = !tokens.is_empty();
    SttOutput {
        text: result.text.trim().to_string(),
        lang,
        timed,
        tokens,
        segments: Vec::new(),
    }
}
