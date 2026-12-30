//! Post-capture pipeline: prepare 16 kHz audio → STT → diarization →
//! aligned transcript segments (T005–T008 orchestration, FR-003/FR-004).
//! Split into `prepare`/`process` so a failed cloud STT run can be retried
//! manually on the same audio (FR-012) before the temp files are deleted.

use crate::capture::{self, Kind, Session};
use crate::diarize::{self, AlignedSegment, Diarizer};
use crate::stt::{SpeechToText, SttOutput};
use anyhow::Result;
use serde::Serialize;
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Backend {
    Local,
    Cloud,
}

#[derive(Clone, Debug, Serialize)]
pub struct Segment {
    pub speaker: Option<String>,
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct Outcome {
    pub kind: Kind,
    pub text: String,
    pub language: Option<String>,
    pub duration_ms: i64,
    pub backend: Backend,
    pub segments: Vec<Segment>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Progress {
    pub phase: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Recorded audio ready for processing: the 16 kHz mono WAV plus session meta.
pub struct PreparedAudio {
    pub wav: PathBuf,
    pub kind: Kind,
    pub duration_ms: i64,
}

/// Stop the capture and mix the sources into `audio16k.wav`.
pub fn prepare(session: &mut Session) -> Result<PreparedAudio> {
    session.stop_recording()?;
    let wav = capture::prepare_audio16k(&session.work_dir, session.kind)?;
    Ok(PreparedAudio {
        wav,
        kind: session.kind,
        duration_ms: session.started.elapsed().as_millis() as i64,
    })
}

/// STT → diarization → alignment on an already-prepared WAV.
/// `work_dir` is only used to locate the WAV; deletion is the caller's job.
pub fn process(
    prepared: &PreparedAudio,
    stt: &dyn SpeechToText,
    backend: Backend,
    diarizer: Option<&Diarizer>,
    emit: &dyn Fn(Progress),
) -> Result<Outcome> {
    emit(Progress {
        phase: "transcribing",
        detail: None,
    });
    let stt_out = stt.transcribe(&prepared.wav)?;
    let segments = process_segments(prepared, &stt_out, diarizer, emit)?;

    Ok(Outcome {
        kind: prepared.kind,
        text: stt_out.text,
        language: stt_out.lang,
        duration_ms: prepared.duration_ms,
        backend,
        segments,
    })
}

/// Convenience: prepare + process in one go (fresh recordings).
pub fn run(
    session: &mut Session,
    stt: &dyn SpeechToText,
    backend: Backend,
    diarizer: Option<&Diarizer>,
    emit: &dyn Fn(Progress),
) -> Result<Outcome> {
    emit(Progress {
        phase: "preparing",
        detail: None,
    });
    let prepared = prepare(session)?;
    process(&prepared, stt, backend, diarizer, emit)
}

fn process_segments(
    prepared: &PreparedAudio,
    stt_out: &SttOutput,
    diarizer: Option<&Diarizer>,
    emit: &dyn Fn(Progress),
) -> Result<Vec<Segment>> {
    if !prepared.kind.needs_diarization() {
        return Ok(dictation_segments(stt_out, prepared.duration_ms));
    }
    match diarizer {
        Some(d) => {
            emit(Progress {
                phase: "diarizing",
                detail: None,
            });
            let diar_segments = diarize::diarize_wav(
                d,
                &prepared.wav,
                Some(&mut |done, total| {
                    emit(Progress {
                        phase: "diarizing",
                        detail: Some(format!("{done}/{total}")),
                    });
                }),
            )?;
            emit(Progress {
                phase: "aligning",
                detail: None,
            });
            Ok(diarize::align(stt_out, &diar_segments)
                .into_iter()
                .map(aligned_to_segment)
                .collect())
        }
        None => Ok(dictation_segments(stt_out, prepared.duration_ms)),
    }
}

fn dictation_segments(stt: &SttOutput, duration_ms: i64) -> Vec<Segment> {
    if stt.text.is_empty() {
        return Vec::new();
    }
    vec![Segment {
        speaker: None,
        start_ms: 0,
        end_ms: duration_ms,
        text: stt.text.clone(),
    }]
}

fn aligned_to_segment(a: AlignedSegment) -> Segment {
    Segment {
        speaker: Some(a.speaker),
        start_ms: a.start_ms,
        end_ms: a.end_ms,
        text: a.text,
    }
}
