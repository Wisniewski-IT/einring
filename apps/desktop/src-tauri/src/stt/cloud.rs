//! Cloud STT via the BFF proxy `POST /api/transcribe/stt` (T007, FR-006/FR-012).
//! The desktop sends the 16 kHz WAV body; the BFF attaches the deployment or
//! per-user (BYOK) credential and returns the upstream JSON verbatim.

use super::{SpeechToText, SttOutput, SttSegment, TimedToken};
use anyhow::{anyhow, Context, Result};
use serde::Deserialize;
use std::path::Path;
use std::time::Duration;

const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

pub struct CloudStt {
    agent: ureq::Agent,
    url: String,
    token: String,
}

impl CloudStt {
    /// `bff_url` is the API base (e.g. `https://bff.example.com`); `token` is
    /// the user's Authentik access token, passed per call by the webview.
    pub fn new(bff_url: &str, token: &str) -> Self {
        let config = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_global(Some(UPSTREAM_TIMEOUT))
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .build();
        Self {
            agent: ureq::Agent::new_with_config(config),
            url: format!("{}/api/transcribe/stt", bff_url.trim_end_matches('/')),
            token: token.to_string(),
        }
    }
}

#[derive(Deserialize)]
struct UpstreamJson {
    text: Option<String>,
    #[serde(default)]
    segments: Vec<UpstreamSegment>,
    #[serde(default)]
    words: Vec<UpstreamWord>,
}

#[derive(Deserialize)]
struct UpstreamSegment {
    start: Option<f64>,
    end: Option<f64>,
    text: Option<String>,
}

#[derive(Deserialize)]
struct UpstreamWord {
    word: Option<String>,
    start: Option<f64>,
    end: Option<f64>,
}

fn sec_to_ms(v: Option<f64>) -> Option<i64> {
    v.map(|s| (s * 1000.0).round() as i64)
}

impl SpeechToText for CloudStt {
    fn transcribe(&self, wav_16k: &Path) -> Result<SttOutput> {
        let bytes = std::fs::read(wav_16k)
            .with_context(|| format!("cannot read {}", wav_16k.display()))?;
        let mut res = self
            .agent
            .post(&self.url)
            .header("authorization", &format!("Bearer {}", self.token))
            .header("content-type", "audio/wav")
            .send(bytes)
            .map_err(|e| anyhow!("cloud STT request failed: {e}"))?;
        let status = res.status().as_u16();
        let body = res
            .body_mut()
            .with_config()
            .limit(64 * 1024 * 1024)
            .read_to_string()
            .context("cannot read cloud STT response")?;
        if !(200..300).contains(&status) {
            let detail: String = body.chars().take(300).collect();
            return Err(anyhow!("cloud STT failed (HTTP {status}): {detail}"));
        }
        parse_upstream(&body)
    }
}

fn parse_upstream(body: &str) -> Result<SttOutput> {
    let parsed: UpstreamJson = match serde_json::from_str(body) {
        Ok(p) => p,
        Err(_) => {
            // Non-JSON upstream body — treat it as plain text.
            return Ok(SttOutput {
                text: body.trim().to_string(),
                lang: None,
                timed: false,
                tokens: Vec::new(),
                segments: Vec::new(),
            });
        }
    };

    let mut segments = Vec::new();
    for s in &parsed.segments {
        let (Some(start_ms), Some(end_ms)) = (sec_to_ms(s.start), sec_to_ms(s.end)) else {
            continue;
        };
        let text = s.text.clone().unwrap_or_default().trim().to_string();
        if !text.is_empty() {
            segments.push(SttSegment {
                start_ms,
                end_ms: end_ms.max(start_ms),
                text,
            });
        }
    }

    let mut tokens = Vec::new();
    for w in &parsed.words {
        let (Some(start_ms), Some(end_ms)) = (sec_to_ms(w.start), sec_to_ms(w.end)) else {
            continue;
        };
        let text = w.word.clone().unwrap_or_default();
        if !text.is_empty() {
            tokens.push(TimedToken {
                text,
                start_ms,
                end_ms: end_ms.max(start_ms),
            });
        }
    }

    let text = parsed
        .text
        .clone()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .or_else(|| {
            let joined = segments
                .iter()
                .map(|s| s.text.as_str())
                .collect::<Vec<_>>()
                .join(" ");
            if joined.is_empty() {
                None
            } else {
                Some(joined)
            }
        })
        .unwrap_or_default();

    let timed = !tokens.is_empty() || !segments.is_empty();
    Ok(SttOutput {
        text,
        lang: None,
        timed,
        tokens,
        segments,
    })
}
