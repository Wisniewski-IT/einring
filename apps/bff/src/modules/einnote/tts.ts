import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Deployment-configured TTS voice (FR-009). `url` is the .onnx URL; the
 * piper config lives at `<url>.json` (rhasspy/piper-voices layout). */
export interface TtsVoiceConfig {
  id: string;
  language: string;
  label: string;
  quality: string;
  url: string;
  sha256: string;
  jsonSha256?: string;
}

export interface TtsSettings {
  voices: TtsVoiceConfig[];
  maxChars: number;
  cacheMb: number;
  concurrency: number;
  queue: number;
  timeoutMs: number;
}

export type TtsErrorCode =
  | "unknown_voice"
  | "too_long"
  | "empty"
  | "unavailable"
  | "queue_full"
  | "generation_failed";

export class TtsError extends Error {
  constructor(
    readonly code: TtsErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const HF = "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0";

function hfVoice(
  id: string,
  language: string,
  label: string,
  quality: string,
  path: string,
  sha256: string,
  jsonSha256: string,
): TtsVoiceConfig {
  return { id, language, label, quality, url: `${HF}/${path}`, sha256, jsonSha256 };
}

/** Default catalog: two voices per UI language, low quality where available
 * (research.md — pins verified 2026-12-12). */
export const DEFAULT_TTS_VOICES: TtsVoiceConfig[] = [
  hfVoice(
    "de-thorsten-low",
    "de",
    "Thorsten",
    "low",
    "de/de_DE/thorsten/low/de_DE-thorsten-low.onnx",
    "9ac27fad17cec5c1a791161976a64f026f16fc058b400b1fea62565b8b2cf375",
    "df38e892ed949f62d0c40978bc666de0b341c5f7921840ae7c72f4df8e8ffa05",
  ),
  hfVoice(
    "de-ramona-low",
    "de",
    "Ramona",
    "low",
    "de/de_DE/ramona/low/de_DE-ramona-low.onnx",
    "a1068592532aad8c49bf3d1a01b8749c11d7dba726689ee28ad64e7b627ae4c5",
    "64906ab7a050ac685fa3dcea044baa798f67ed77be164f9c668a69298c6487d2",
  ),
  hfVoice(
    "en-lessac-low",
    "en",
    "Lessac",
    "low",
    "en/en_US/lessac/low/en_US-lessac-low.onnx",
    "f7d01dde371555732c4c314111ac79672b1a5ce2fc19266ab42178fd8df7f375",
    "45754dfdebb3b8661c3fc564713772deec6e064feeb5b4e9594857dc7305193a",
  ),
  hfVoice(
    "en-amy-low",
    "en",
    "Amy",
    "low",
    "en/en_US/amy/low/en_US-amy-low.onnx",
    "a5a91abb7de0f104358a25aded480ddacf1ff0762886325886ec406a2e86aab3",
    "2250a9a605b8dc35a116717fadc5056695dd809e34a15d02f72a0f52d53d3ebb",
  ),
  hfVoice(
    "fr-siwis-low",
    "fr",
    "Siwis",
    "low",
    "fr/fr_FR/siwis/low/fr_FR-siwis-low.onnx",
    "a7b7dcaf87229b32af8275cb1a719371234ea677bc0313d2289d5c50ab0ac53d",
    "9722527d748c284f6dd7639c4b4e661853d4f7d4514079571f67d6a97a652b69",
  ),
  hfVoice(
    "fr-gilles-low",
    "fr",
    "Gilles",
    "low",
    "fr/fr_FR/gilles/low/fr_FR-gilles-low.onnx",
    "5cd711846720e261c2a176f6924c198a7424d0a75dd4b0a5357a5fb9cb739285",
    "5a47cc0789e91267d17666bbec842dd92950669271a09023eb6970ee364cf88a",
  ),
  hfVoice(
    "ru-ruslan-medium",
    "ru",
    "Ruslan",
    "medium",
    "ru/ru_RU/ruslan/medium/ru_RU-ruslan-medium.onnx",
    "72a5f88e0b20928064eb45d88e1daa21f8af62d18613580d32cbb4aed48dcf7f",
    "706a4fb17bc304abd07809b552deae615e64dcbffbfbd09854ba37ca59e88117",
  ),
  hfVoice(
    "ru-irina-medium",
    "ru",
    "Irina",
    "medium",
    "ru/ru_RU/irina/medium/ru_RU-irina-medium.onnx",
    "8ff38212d23da300bbe3705c645e6e5b9475f0bfde01558eb17813e22acaaaaa",
    "c2ec28bb38e2b59e93b959b3e40348c1afebbd272f30fed5d41205d08e98a9d7",
  ),
];

export function ttsCacheKey(voiceId: string, text: string): string {
  return createHash("sha256").update(`${voiceId}\n${text}`, "utf8").digest("hex");
}

function sha256File(path: string): string {
  // Synchronous read: voice files are hashed once per process at most (memoized).
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export interface TtsResult {
  audio: Buffer;
  contentType: string;
  cached: boolean;
}

/** Generation backend seam (NFR-005): implementations turn text into wav
 * bytes for one provisioned voice. The default is piper; a cloud backend can
 * implement the same shape later. */
export interface TtsProvider {
  synthesize(text: string, voice: TtsVoiceConfig): Promise<Buffer>;
}

type SpawnImpl = typeof spawn;
type FetchImpl = typeof fetch;

/** piper1-gpl backend: argv-only `python3 -m piper_tts` child process. */
export class PiperTtsProvider implements TtsProvider {
  private verified = new Set<string>();

  constructor(
    private voicesDir: string,
    private timeoutMs: number,
    private spawnImpl: SpawnImpl = spawn,
    private fetchImpl: FetchImpl = fetch,
  ) {}

  async synthesize(text: string, voice: TtsVoiceConfig): Promise<Buffer> {
    await this.ensureVoice(voice);
    const workDir = join(this.voicesDir, `.work-${randomUUID()}`);
    mkdirSync(workDir, { recursive: true });
    const out = join(workDir, "out.wav");
    try {
      await this.run(
        [
          "-m",
          "piper_tts",
          "--data-dir",
          this.voicesDir,
          "-m",
          voiceName(voice),
          "-f",
          out,
          "--",
          text,
        ],
        this.timeoutMs,
      );
      if (!existsSync(out)) throw new TtsError("generation_failed", "piper produced no audio");
      return await readFile(out);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  /** Lazily downloads and hash-pins both voice artifacts; pre-seeded files
   * are accepted after the same verification (NFR-003). */
  async ensureVoice(voice: TtsVoiceConfig): Promise<void> {
    if (this.verified.has(voice.id)) return;
    mkdirSync(this.voicesDir, { recursive: true });
    const name = voiceName(voice);
    const onnxPath = join(this.voicesDir, `${name}.onnx`);
    const jsonPath = join(this.voicesDir, `${name}.onnx.json`);
    await this.ensureFile(voice.url, onnxPath, voice.sha256);
    if (voice.jsonSha256) {
      await this.ensureFile(`${voice.url}.json`, jsonPath, voice.jsonSha256);
    } else if (!existsSync(jsonPath)) {
      await download(this.fetchImpl, `${voice.url}.json`, jsonPath);
    }
    this.verified.add(voice.id);
  }

  private async ensureFile(url: string, path: string, sha256: string): Promise<void> {
    if (existsSync(path)) {
      if (sha256File(path) === sha256) return;
      rmSync(path, { force: true });
    }
    const tmp = `${path}.part-${randomUUID()}`;
    try {
      await download(this.fetchImpl, url, tmp);
      if (sha256File(tmp) !== sha256) {
        throw new TtsError("unavailable", `voice download failed integrity check`);
      }
      renameSync(tmp, path);
    } catch (err) {
      rmSync(tmp, { force: true });
      if (err instanceof TtsError) throw err;
      throw new TtsError("unavailable", "voice download failed");
    }
  }

  /** Exported for tests: argv-only execution with timeout and no shell. */
  run(argv: string[], timeoutMs: number): Promise<void> {
    return new Promise((resolvePromise, rejectPromise) => {
      let child: ReturnType<SpawnImpl>;
      try {
        child = this.spawnImpl("python3", argv, { stdio: ["ignore", "ignore", "pipe"] });
      } catch {
        rejectPromise(new TtsError("unavailable", "piper runtime not available"));
        return;
      }
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectPromise(new TtsError("generation_failed", "generation timed out"));
      }, timeoutMs);
      child.on("error", () => {
        clearTimeout(timer);
        rejectPromise(new TtsError("unavailable", "piper runtime not available"));
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        if (code === 0) resolvePromise();
        else rejectPromise(new TtsError("generation_failed", `piper exited with code ${code}`));
      });
    });
  }
}

async function download(fetchImpl: FetchImpl, url: string, path: string): Promise<void> {
  const res = await fetchImpl(url);
  if (!res.ok || !res.body) throw new Error(`download failed: ${res.status}`);
  writeFileSync(path, Buffer.from(await res.arrayBuffer()));
}

function voiceName(voice: TtsVoiceConfig): string {
  return voice.url
    .split("/")
    .pop()!
    .replace(/\.onnx$/, "");
}

export interface TranscodeDeps {
  spawnImpl?: SpawnImpl;
}

/** wav → opus/ogg via ffmpeg when present; falls back to wav (plan open
 * decision 2). */
export async function transcodeOpus(
  wav: Buffer,
  timeoutMs: number,
  spawnImpl: SpawnImpl = spawn,
): Promise<{ audio: Buffer; contentType: string }> {
  const workDir = join(readdirTmpBase(), `.tts-xcode-${randomUUID()}`);
  mkdirSync(workDir, { recursive: true });
  try {
    const input = join(workDir, "in.wav");
    const output = join(workDir, "out.ogg");
    writeFileSync(input, wav);
    const ok = await new Promise<boolean>((resolvePromise) => {
      let child: ReturnType<SpawnImpl>;
      try {
        child = spawnImpl(
          "ffmpeg",
          ["-y", "-v", "error", "-i", input, "-c:a", "libopus", "-b:a", "32k", output],
          { stdio: ["ignore", "ignore", "ignore"] },
        );
      } catch {
        resolvePromise(false);
        return;
      }
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolvePromise(false);
      }, timeoutMs);
      child.on("error", () => {
        clearTimeout(timer);
        resolvePromise(false);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolvePromise(code === 0 && existsSync(output));
      });
    });
    if (ok) return { audio: await readFile(output), contentType: "audio/ogg" };
    return { audio: wav, contentType: "audio/wav" };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function readdirTmpBase(): string {
  return tmpdir();
}

/** Cache + bounded-generation front of the provider (NFR-001, NFR-004,
 * FR-010). Cache artifacts are user-independent, keyed by voice+text. */
export class TtsService {
  private active = 0;
  private waiters: (() => void)[] = [];

  constructor(
    private settings: TtsSettings,
    private provider: TtsProvider,
    private cacheDir: string,
    private transcode: typeof transcodeOpus = transcodeOpus,
  ) {}

  voices(): { id: string; language: string; label: string; quality: string }[] {
    return this.settings.voices.map(({ id, language, label, quality }) => ({
      id,
      language,
      label,
      quality,
    }));
  }

  findVoice(id: string): TtsVoiceConfig | undefined {
    return this.settings.voices.find((v) => v.id === id);
  }

  async synthesize(text: string, voiceId: string): Promise<TtsResult> {
    const voice = this.findVoice(voiceId);
    if (!voice) throw new TtsError("unknown_voice", "unknown voice");
    const trimmed = text.trim();
    if (!trimmed) throw new TtsError("empty", "nothing to read");
    if ([...trimmed].length > this.settings.maxChars) {
      throw new TtsError("too_long", "text too long");
    }
    const key = ttsCacheKey(voiceId, trimmed);
    const cached = this.cacheRead(key);
    if (cached) return { ...cached, cached: true };
    await this.acquire();
    try {
      // Re-check inside the gate: a parallel generation may have populated it.
      const hit = this.cacheRead(key);
      if (hit) return { ...hit, cached: true };
      const wav = await this.provider.synthesize(trimmed, voice);
      const out = await this.transcode(wav, this.settings.timeoutMs);
      this.cacheWrite(key, out.audio, out.contentType);
      return { ...out, cached: false };
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.settings.concurrency) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.waiters.length >= this.settings.queue) {
      return Promise.reject(new TtsError("queue_full", "generation queue full"));
    }
    return new Promise((resolvePromise) => {
      this.waiters.push(() => {
        this.active += 1;
        resolvePromise();
      });
    });
  }

  private release(): void {
    this.active -= 1;
    const next = this.waiters.shift();
    if (next) next();
  }

  private cacheRead(key: string): { audio: Buffer; contentType: string } | undefined {
    for (const [ext, contentType] of [
      [".ogg", "audio/ogg"],
      [".wav", "audio/wav"],
    ] as const) {
      const path = join(this.cacheDir, `${key}${ext}`);
      if (existsSync(path)) {
        try {
          return { audio: readFileSync(path), contentType };
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }

  private cacheWrite(key: string, audio: Buffer, contentType: string): void {
    mkdirSync(this.cacheDir, { recursive: true });
    const ext = contentType === "audio/ogg" ? ".ogg" : ".wav";
    const tmp = join(this.cacheDir, `${key}${ext}.part-${randomUUID()}`);
    try {
      writeFileSync(tmp, audio);
      renameSync(tmp, join(this.cacheDir, `${key}${ext}`));
    } catch {
      rmSync(tmp, { force: true });
    }
    this.evict();
  }

  /** Oldest-first eviction above the configured cache size cap. */
  private evict(): void {
    let entries: { name: string; bytes: number; mtime: number }[];
    try {
      entries = readdirSync(this.cacheDir)
        .filter((n) => n.endsWith(".ogg") || n.endsWith(".wav"))
        .map((name) => {
          const st = statSync(join(this.cacheDir, name));
          return { name, bytes: st.size, mtime: st.mtimeMs };
        });
    } catch {
      return;
    }
    const capBytes = this.settings.cacheMb * 1024 * 1024;
    let total = entries.reduce((sum, e) => sum + e.bytes, 0);
    entries.sort((a, b) => a.mtime - b.mtime);
    for (const entry of entries) {
      if (total <= capBytes) break;
      rmSync(join(this.cacheDir, entry.name), { force: true });
      total -= entry.bytes;
    }
  }
}

/** Test hook: write a pre-made artifact into the cache layout. */
export function ttsCacheSeed(cacheDir: string, voiceId: string, text: string, audio: Buffer): void {
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, `${ttsCacheKey(voiceId, text.trim())}.ogg`), audio);
}

/** Test hook: a provider that echoes deterministic wav-ish bytes. */
export function fakeTtsProvider(bytes = Buffer.from("RIFF-fake-wav")): TtsProvider & {
  calls: { text: string; voice: string }[];
} {
  const calls: { text: string; voice: string }[] = [];
  return {
    calls,
    async synthesize(text: string, voice: TtsVoiceConfig) {
      calls.push({ text, voice: voice.id });
      return bytes;
    },
  };
}
