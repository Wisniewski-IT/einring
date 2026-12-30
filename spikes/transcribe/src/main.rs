use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Parser)]
#[command(name = "transcribe-spike")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Record mic + system loopback to WAV files for N seconds
    Record {
        #[arg(long, default_value_t = 10)]
        seconds: u64,
        #[arg(long, default_value = "recordings")]
        out: PathBuf,
    },
    /// Transcribe a WAV file with sherpa-onnx (offline ASR)
    Transcribe {
        wav: PathBuf,
        #[arg(long)]
        model_dir: PathBuf,
    },
    /// Diarize a WAV file with sherpa-onnx (offline speaker diarization)
    Diarize {
        wav: PathBuf,
        #[arg(long)]
        seg_model: PathBuf,
        #[arg(long)]
        emb_model: PathBuf,
        #[arg(long, default_value_t = 4)]
        num_speakers: i32,
    },
    /// Mix mic.wav + system.wav into one 16kHz mono WAV for ASR
    Mix {
        mic: PathBuf,
        system: PathBuf,
        out: PathBuf,
    },
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.cmd {
        Cmd::Record { seconds, out } => record(seconds, out),
        Cmd::Transcribe { wav, model_dir } => transcribe(&wav, &model_dir),
        Cmd::Diarize {
            wav,
            seg_model,
            emb_model,
            num_speakers,
        } => diarize(&wav, &seg_model, &emb_model, num_speakers),
        Cmd::Mix { mic, system, out } => mix(&mic, &system, &out),
    }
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

fn write_wav_native(path: &PathBuf, samples: &[f32], rate: u32) -> Result<()> {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: rate,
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

fn write_wav_16k(path: &PathBuf, samples: &[f32]) -> Result<()> {
    write_wav_native(path, samples, 16000)
}

fn record(seconds: u64, out: PathBuf) -> Result<()> {
    std::fs::create_dir_all(&out)?;
    let host = cpal::default_host();

    let mic_samples = Arc::new(Mutex::new(Vec::<f32>::new()));
    let sys_samples = Arc::new(Mutex::new(Vec::<f32>::new()));
    let mic_rate = Arc::new(Mutex::new(0u32));
    let sys_rate = Arc::new(Mutex::new(0u32));

    // --- microphone ---
    let mic_dev = host
        .default_input_device()
        .context("no default input device")?;
    let mic_config = mic_dev.default_input_config()?;
    *mic_rate.lock().unwrap() = mic_config.sample_rate();
    let mic_buf = mic_samples.clone();
    let mic_stream = build_stream(&mic_dev, &mic_config, move |data: &[f32]| {
        mic_buf.lock().unwrap().extend_from_slice(data);
    })?;
    mic_stream.play()?;

    // --- system loopback (cpal 0.18: input stream on output device = loopback on WASAPI) ---
    let out_dev = host
        .default_output_device()
        .context("no default output device")?;
    let out_config = out_dev.default_output_config()?;
    *sys_rate.lock().unwrap() = out_config.sample_rate();
    let sys_buf = sys_samples.clone();
    let sys_stream = build_stream(&out_dev, &out_config, move |data: &[f32]| {
        sys_buf.lock().unwrap().extend_from_slice(data);
    })?;
    sys_stream.play()?;

    eprintln!(
        "recording {}s (mic {} Hz, system {} Hz) ...",
        seconds,
        mic_rate.lock().unwrap(),
        sys_rate.lock().unwrap()
    );
    std::thread::sleep(Duration::from_secs(seconds));

    drop(mic_stream);
    drop(sys_stream);
    std::thread::sleep(Duration::from_millis(200));

    let mic = mic_samples.lock().unwrap();
    let sys = sys_samples.lock().unwrap();
    let mic_path = out.join("mic.wav");
    let sys_path = out.join("system.wav");
    write_wav_native(&mic_path, &mic, *mic_rate.lock().unwrap())?;
    write_wav_native(&sys_path, &sys, *sys_rate.lock().unwrap())?;
    eprintln!(
        "wrote {} ({} samples) and {} ({} samples)",
        mic_path.display(),
        mic.len(),
        sys_path.display(),
        sys.len()
    );
    Ok(())
}

fn build_stream<F>(
    device: &cpal::Device,
    config: &cpal::SupportedStreamConfig,
    sink: F,
) -> Result<cpal::Stream>
where
    F: Fn(&[f32]) + Send + Sync + 'static,
{
    let channels = config.channels() as usize;
    let stream_config = config.config();
    let sink = Arc::new(sink);
    let err_fn = |err| eprintln!("audio stream error: {err}");
    let downmix = move |data: &[f32]| -> Vec<f32> {
        if channels <= 1 {
            return data.to_vec();
        }
        data.chunks_exact(channels)
            .map(|f| f.iter().sum::<f32>() / channels as f32)
            .collect()
    };
    match config.sample_format() {
        cpal::SampleFormat::F32 => Ok(device.build_input_stream(
            stream_config,
            move |data: &[f32], _| sink(&downmix(data)),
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
                sink(&downmix(&f))
            },
            err_fn,
            None,
        )?),
        fmt => anyhow::bail!("unsupported sample format {fmt:?}"),
    }
}

fn transcribe(wav: &PathBuf, model_dir: &PathBuf) -> Result<()> {
    let wave = sherpa_onnx::Wave::read(&wav.to_string_lossy())
        .ok_or_else(|| anyhow::anyhow!("failed to read wav"))?;
    let find = |suffix: &str| -> Result<String> {
        let entry = std::fs::read_dir(model_dir)?
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .find(|n| n.ends_with(suffix))
            .ok_or_else(|| anyhow::anyhow!("no file ending {suffix} in {}", model_dir.display()))?;
        Ok(model_dir.join(entry).to_string_lossy().to_string())
    };
    let samples = to_16k(wave.samples(), wave.sample_rate());
    let config = sherpa_onnx::OfflineRecognizerConfig {
        model_config: sherpa_onnx::OfflineModelConfig {
            whisper: sherpa_onnx::OfflineWhisperModelConfig {
                encoder: Some(find("encoder.int8.onnx")?),
                decoder: Some(find("decoder.int8.onnx")?),
                ..Default::default()
            },
            tokens: Some(find("tokens.txt")?),
            num_threads: 4,
            ..Default::default()
        },
        ..Default::default()
    };
    let recognizer =
        sherpa_onnx::OfflineRecognizer::create(&config).context("failed to create recognizer")?;
    let stream = recognizer.create_stream();
    stream.accept_waveform(16000, &samples);
    recognizer.decode(&stream);
    let result = stream
        .get_result()
        .ok_or_else(|| anyhow::anyhow!("no result"))?;
    println!("{}", result.text);
    Ok(())
}

fn diarize(
    wav: &PathBuf,
    seg_model: &PathBuf,
    emb_model: &PathBuf,
    num_speakers: i32,
) -> Result<()> {
    let config = sherpa_onnx::OfflineSpeakerDiarizationConfig {
        segmentation: sherpa_onnx::OfflineSpeakerSegmentationModelConfig {
            pyannote: sherpa_onnx::OfflineSpeakerSegmentationPyannoteModelConfig {
                model: Some(seg_model.to_string_lossy().to_string()),
                ..Default::default()
            },
            num_threads: 4,
            ..Default::default()
        },
        embedding: sherpa_onnx::SpeakerEmbeddingExtractorConfig {
            model: Some(emb_model.to_string_lossy().to_string()),
            num_threads: 4,
            ..Default::default()
        },
        clustering: sherpa_onnx::FastClusteringConfig {
            num_clusters: num_speakers,
            ..Default::default()
        },
        ..Default::default()
    };
    let sd = sherpa_onnx::OfflineSpeakerDiarization::create(&config)
        .context("failed to create diarizer")?;
    let wave = sherpa_onnx::Wave::read(&wav.to_string_lossy())
        .ok_or_else(|| anyhow::anyhow!("failed to read wav"))?;
    let samples = to_16k(wave.samples(), wave.sample_rate());
    let result = sd
        .process_with_callback(&samples, |done, total| {
            eprintln!("progress: {done}/{total}");
        })
        .context("diarization failed")?;
    println!("speakers: {}", result.num_speakers());
    for s in result.sort_by_start_time() {
        println!("{:.3}--{:.3} speaker_{:02}", s.start, s.end, s.speaker);
    }
    Ok(())
}

fn mix(mic: &PathBuf, system: &PathBuf, out: &PathBuf) -> Result<()> {
    let (a, arate) = read_wav(mic)?;
    let (b, grate) = read_wav(system)?;
    let a = to_16k(&a, arate as i32);
    let b = to_16k(&b, grate as i32);
    let n = a.len().max(b.len());
    let mut mixed = vec![0f32; n];
    for i in 0..n {
        let av = a.get(i).copied().unwrap_or(0.0);
        let bv = b.get(i).copied().unwrap_or(0.0);
        mixed[i] = (av + bv) * 0.5;
    }
    write_wav_16k(out, &mixed)
}

fn read_wav(path: &PathBuf) -> Result<(Vec<f32>, u32)> {
    let mut r = hound::WavReader::open(path)?;
    let spec = r.spec();
    let rate = spec.sample_rate;
    let samples: Vec<f32> = match (spec.channels, spec.bits_per_sample, spec.sample_format) {
        (1, 16, hound::SampleFormat::Int) => r
            .samples::<i16>()
            .map(|s| s.map(|v| v as f32 / i16::MAX as f32))
            .collect::<Result<_, _>>()?,
        (1, 32, hound::SampleFormat::Float) => r.samples::<f32>().collect::<Result<_, _>>()?,
        _ => anyhow::bail!("unsupported wav format {:?}", spec),
    };
    Ok((samples, rate))
}
