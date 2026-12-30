//! Speaker diarization via sherpa-onnx `OfflineSpeakerDiarization`
//! (pyannote segmentation-3.0 + 3D-Speaker eres2net embedding) and
//! segment↔text alignment (T008, FR-004).

use crate::capture;
use crate::stt::SttOutput;
use anyhow::{Context, Result};
use serde::Serialize;
use sherpa_onnx::{
    OfflineSpeakerDiarization, OfflineSpeakerDiarizationConfig,
    OfflineSpeakerSegmentationModelConfig, OfflineSpeakerSegmentationPyannoteModelConfig,
    SpeakerEmbeddingExtractorConfig,
};
use std::path::Path;

#[derive(Clone, Debug, Serialize)]
pub struct DiarSegment {
    pub start_ms: i64,
    pub end_ms: i64,
    pub speaker: i32,
}

#[derive(Clone, Debug, Serialize)]
pub struct AlignedSegment {
    pub speaker: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

pub struct Diarizer {
    sd: OfflineSpeakerDiarization,
}

impl Diarizer {
    /// `seg_dir` contains the pyannote segmentation model (`model.int8.onnx`
    /// preferred, `model.onnx` fallback); `emb_model` is the 3D-Speaker ONNX.
    pub fn new(seg_dir: &Path, emb_model: &Path) -> Result<Self> {
        let seg_model = ["model.int8.onnx", "model.onnx"]
            .iter()
            .map(|f| seg_dir.join(f))
            .find(|p| p.is_file())
            .with_context(|| {
                format!("no segmentation model in {}", seg_dir.display())
            })?;
        let config = OfflineSpeakerDiarizationConfig {
            segmentation: OfflineSpeakerSegmentationModelConfig {
                pyannote: OfflineSpeakerSegmentationPyannoteModelConfig {
                    model: Some(seg_model.to_string_lossy().to_string()),
                    ..Default::default()
                },
                num_threads: 4,
                ..Default::default()
            },
            embedding: SpeakerEmbeddingExtractorConfig {
                model: Some(emb_model.to_string_lossy().to_string()),
                num_threads: 4,
                ..Default::default()
            },
            ..Default::default()
        };
        let sd = OfflineSpeakerDiarization::create(&config)
            .context("failed to create sherpa-onnx diarizer")?;
        Ok(Self { sd })
    }

    /// Diarize 16 kHz mono f32 samples; `progress(done,total)` fires per
    /// embedding chunk when provided.
    pub fn diarize(
        &self,
        samples_16k: &[f32],
        progress: Option<&mut dyn FnMut(i32, i32)>,
    ) -> Result<Vec<DiarSegment>> {
        let result = match progress {
            Some(cb) => self.sd.process_with_callback(samples_16k, cb),
            None => self.sd.process(samples_16k),
        }
        .context("diarization failed")?;
        Ok(result
            .sort_by_start_time()
            .into_iter()
            .map(|s| DiarSegment {
                start_ms: (s.start * 1000.0) as i64,
                end_ms: (s.end * 1000.0) as i64,
                speaker: s.speaker,
            })
            .collect())
    }
}

/// Convenience: diarize the prepared 16 kHz WAV in `dir`.
pub fn diarize_wav(
    diarizer: &Diarizer,
    wav: &Path,
    progress: Option<&mut dyn FnMut(i32, i32)>,
) -> Result<Vec<DiarSegment>> {
    let samples = capture::wav_samples_16k(wav)?;
    diarizer.diarize(&samples, progress)
}

fn speaker_label(idx: i32) -> String {
    format!("Speaker {}", idx.max(0) + 1)
}

/// Index of the diarization segment covering `ms`, else the nearest one.
fn speaker_at(diar: &[DiarSegment], ms: i64) -> i32 {
    if diar.is_empty() {
        return 0;
    }
    if let Some(s) = diar.iter().find(|s| ms >= s.start_ms && ms < s.end_ms) {
        return s.speaker;
    }
    diar.iter()
        .min_by_key(|s| {
            if ms < s.start_ms {
                s.start_ms - ms
            } else {
                ms - s.end_ms
            }
        })
        .map(|s| s.speaker)
        .unwrap_or(0)
}

/// Speaker with the largest time overlap against [start_ms, end_ms].
fn speaker_for_span(diar: &[DiarSegment], start_ms: i64, end_ms: i64) -> i32 {
    if diar.is_empty() {
        return 0;
    }
    let mut best: Option<(i64, i32)> = None;
    for s in diar {
        let overlap = (end_ms.min(s.end_ms) - start_ms.max(s.start_ms)).max(0);
        if best.map(|(o, _)| overlap > o).unwrap_or(true) {
            best = Some((overlap, s.speaker));
        }
    }
    best.map(|(_, sp)| sp).unwrap_or_else(|| speaker_at(diar, (start_ms + end_ms) / 2))
}

fn push_run(out: &mut Vec<AlignedSegment>, speaker: i32, start_ms: i64, end_ms: i64, text: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last.speaker == speaker_label(speaker) {
            last.text.push(' ');
            last.text.push_str(text);
            last.end_ms = end_ms;
            return;
        }
    }
    out.push(AlignedSegment {
        speaker: speaker_label(speaker),
        start_ms,
        end_ms,
        text: text.to_string(),
    });
}

/// Join SentencePiece-style tokens (`▁` marks word starts) into readable text.
fn join_tokens(tokens: &[String]) -> String {
    let joined: String = tokens
        .iter()
        .map(|t| t.replace('▁', " "))
        .collect();
    joined.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Align STT output to diarization segments (FR-004). Token timings win;
/// segment timings next; otherwise text is distributed proportionally to
/// diarized speaking time.
pub fn align(stt: &SttOutput, diar: &[DiarSegment]) -> Vec<AlignedSegment> {
    if stt.timed && !stt.tokens.is_empty() {
        align_tokens(stt, diar)
    } else if !stt.segments.is_empty() {
        align_segments(stt, diar)
    } else {
        align_proportional(&stt.text, diar)
    }
}

fn align_tokens(stt: &SttOutput, diar: &[DiarSegment]) -> Vec<AlignedSegment> {
    // Group consecutive tokens by speaker; token text is joined per run.
    let mut runs: Vec<(i32, i64, i64, Vec<String>)> = Vec::new();
    for tok in &stt.tokens {
        let mid = (tok.start_ms + tok.end_ms) / 2;
        let sp = speaker_at(diar, mid);
        match runs.last_mut() {
            Some((s, _, end, texts)) if *s == sp => {
                *end = tok.end_ms;
                texts.push(tok.text.clone());
            }
            _ => runs.push((sp, tok.start_ms, tok.end_ms, vec![tok.text.clone()])),
        }
    }
    let mut out = Vec::new();
    for (sp, start, end, texts) in runs {
        push_run(&mut out, sp, start, end, &join_tokens(&texts));
    }
    if out.is_empty() && !stt.text.is_empty() {
        out.push(AlignedSegment {
            speaker: speaker_label(0),
            start_ms: 0,
            end_ms: stt
                .tokens
                .last()
                .map(|t| t.end_ms)
                .unwrap_or(0),
            text: stt.text.clone(),
        });
    }
    out
}

fn align_segments(stt: &SttOutput, diar: &[DiarSegment]) -> Vec<AlignedSegment> {
    let mut out = Vec::new();
    for seg in &stt.segments {
        let sp = speaker_for_span(diar, seg.start_ms, seg.end_ms);
        push_run(&mut out, sp, seg.start_ms, seg.end_ms, &seg.text);
    }
    if out.is_empty() && !stt.text.is_empty() {
        out.push(AlignedSegment {
            speaker: speaker_label(0),
            start_ms: 0,
            end_ms: stt.segments.last().map(|s| s.end_ms).unwrap_or(0),
            text: stt.text.clone(),
        });
    }
    out
}

fn align_proportional(text: &str, diar: &[DiarSegment]) -> Vec<AlignedSegment> {
    let words: Vec<&str> = text.split_whitespace().collect();
    if words.is_empty() {
        return Vec::new();
    }
    if diar.is_empty() {
        return vec![AlignedSegment {
            speaker: speaker_label(0),
            start_ms: 0,
            end_ms: 0,
            text: text.to_string(),
        }];
    }
    let total: i64 = diar.iter().map(|s| (s.end_ms - s.start_ms).max(1)).sum();
    let mut out = Vec::new();
    let mut cursor = 0usize;
    let mut acc = 0i64;
    for (i, d) in diar.iter().enumerate() {
        acc += (d.end_ms - d.start_ms).max(1);
        let target = if i == diar.len() - 1 {
            words.len()
        } else {
            ((words.len() as i64 * acc) / total) as usize
        };
        if target > cursor {
            let slice = &words[cursor..target.min(words.len())];
            cursor = target.min(words.len());
            push_run(
                &mut out,
                d.speaker,
                d.start_ms,
                d.end_ms,
                &slice.join(" "),
            );
        }
    }
    if cursor < words.len() {
        let sp = diar.last().map(|d| d.speaker).unwrap_or(0);
        let end = diar.last().map(|d| d.end_ms).unwrap_or(0);
        push_run(&mut out, sp, end, end, &words[cursor..].join(" "));
    }
    out
}
