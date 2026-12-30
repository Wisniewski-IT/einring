//! Audio capture sources: microphone and WASAPI loopback via cpal (T004, FR-001).

use anyhow::{Context, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::fs::File;
use std::io::BufWriter;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

type WavSink = Arc<Mutex<Option<hound::WavWriter<BufWriter<File>>>>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceKind {
    Mic,
    /// System output loopback — on WASAPI this is an input stream on the
    /// default output device (validated in `spikes/transcribe/`).
    Loopback,
}

/// A running capture: keeps the cpal streams alive and streams mono PCM into
/// per-source 16-bit WAV files at the device-native sample rate.
pub struct AudioCapture {
    streams: Vec<cpal::Stream>,
    sinks: Vec<WavSink>,
}

impl AudioCapture {
    pub fn start(sources: &[SourceKind], dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(dir)?;
        let host = cpal::default_host();
        let mut streams = Vec::with_capacity(sources.len());
        let mut sinks = Vec::with_capacity(sources.len());

        for kind in sources {
            let name = match kind {
                SourceKind::Mic => "mic",
                SourceKind::Loopback => "system",
            };
            let (device, config) = match kind {
                SourceKind::Mic => {
                    let d = host
                        .default_input_device()
                        .context("no default input device")?;
                    let c = d.default_input_config()?;
                    (d, c)
                }
                SourceKind::Loopback => {
                    let d = host
                        .default_output_device()
                        .context("no default output device")?;
                    let c = d.default_output_config()?;
                    (d, c)
                }
            };
            let rate = config.sample_rate();
            let path = dir.join(format!("{name}.wav"));
            sinks.push(open_sink(&path, rate)?);
            streams.push(build_stream(&device, &config, sinks.last().unwrap().clone())?);
        }

        for stream in &streams {
            stream.play()?;
        }
        Ok(Self { streams, sinks })
    }

    /// Stop all streams and finalize the WAV files. Consumes `self`.
    pub fn finish(mut self) -> Result<()> {
        self.streams.clear();
        std::thread::sleep(Duration::from_millis(200));
        for sink in self.sinks.drain(..) {
            finalize(sink)?;
        }
        Ok(())
    }
}

impl Drop for AudioCapture {
    fn drop(&mut self) {
        self.streams.clear();
        for sink in self.sinks.drain(..) {
            let _ = finalize(sink);
        }
    }
}

fn finalize(sink: WavSink) -> Result<()> {
    if let Ok(mut guard) = sink.lock() {
        if let Some(w) = guard.take() {
            w.finalize()?;
        }
    }
    Ok(())
}

fn open_sink(path: &Path, rate: u32) -> Result<WavSink> {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let w = hound::WavWriter::create(path, spec)
        .with_context(|| format!("cannot create {}", path.display()))?;
    Ok(Arc::new(Mutex::new(Some(w))))
}

fn to_i16(s: f32) -> i16 {
    (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16
}

/// Downmix interleaved `channels`-wide frames to mono and append i16 samples.
fn write_frames(sink: &WavSink, data: &[f32], channels: usize) {
    let Ok(mut guard) = sink.lock() else {
        return;
    };
    let Some(w) = guard.as_mut() else {
        return;
    };
    if channels <= 1 {
        for &s in data {
            let _ = w.write_sample(to_i16(s));
        }
        return;
    }
    for frame in data.chunks_exact(channels) {
        let sum: f32 = frame.iter().sum();
        let _ = w.write_sample(to_i16(sum / channels as f32));
    }
}

fn build_stream(
    device: &cpal::Device,
    config: &cpal::SupportedStreamConfig,
    sink: WavSink,
) -> Result<cpal::Stream> {
    let channels = config.channels() as usize;
    let stream_config = config.config();
    let err_fn = |err| log::error!("audio stream error: {err}");
    match config.sample_format() {
        cpal::SampleFormat::F32 => Ok(device.build_input_stream(
            stream_config,
            move |data: &[f32], _| write_frames(&sink, data, channels),
            err_fn,
            None,
        )?),
        cpal::SampleFormat::I16 => Ok(device.build_input_stream(
            stream_config,
            move |data: &[i16], _| {
                let f: Vec<f32> = data
                    .iter()
                    .map(|s| *s as f32 / i16::MAX as f32)
                    .collect();
                write_frames(&sink, &f, channels);
            },
            err_fn,
            None,
        )?),
        cpal::SampleFormat::I32 => Ok(device.build_input_stream(
            stream_config,
            move |data: &[i32], _| {
                let f: Vec<f32> = data
                    .iter()
                    .map(|s| *s as f32 / i32::MAX as f32)
                    .collect();
                write_frames(&sink, &f, channels);
            },
            err_fn,
            None,
        )?),
        cpal::SampleFormat::F64 => Ok(device.build_input_stream(
            stream_config,
            move |data: &[f64], _| {
                let f: Vec<f32> = data.iter().map(|s| *s as f32).collect();
                write_frames(&sink, &f, channels);
            },
            err_fn,
            None,
        )?),
        fmt => anyhow::bail!("unsupported sample format {fmt:?}"),
    }
}
