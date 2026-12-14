import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TTS_VOICES,
  fakeTtsProvider,
  PiperTtsProvider,
  TtsError,
  TtsService,
  type TtsSettings,
  type TtsVoiceConfig,
  transcodeOpus,
  ttsCacheKey,
  ttsCacheSeed,
} from "./tts.js";

function settings(extra: Partial<TtsSettings> = {}): TtsSettings {
  return {
    voices: DEFAULT_TTS_VOICES,
    maxChars: 100,
    cacheMb: 16,
    concurrency: 1,
    queue: 2,
    timeoutMs: 5000,
    ...extra,
  };
}

function cacheDir() {
  return mkdtempSync(join(tmpdir(), "einnote-tts-cache-"));
}

const fakeTranscode = async (wav: Buffer) => ({ audio: wav, contentType: "audio/ogg" });

describe("ttsCacheKey", () => {
  it("is stable per voice+text and distinct across voices and texts", () => {
    expect(ttsCacheKey("en-ryan-low", "hello")).toBe(ttsCacheKey("en-ryan-low", "hello"));
    expect(ttsCacheKey("en-ryan-low", "hello")).not.toBe(ttsCacheKey("en-lessac-low", "hello"));
    expect(ttsCacheKey("en-ryan-low", "hello")).not.toBe(ttsCacheKey("en-ryan-low", "hello!"));
  });
});

describe("TtsService", () => {
  it("generates once and serves repeats from cache without regenerating (FR-010)", async () => {
    const provider = fakeTtsProvider();
    const svc = new TtsService(settings(), provider, cacheDir(), fakeTranscode);
    const first = await svc.synthesize("hello there", "en-ryan-low");
    expect(first.cached).toBe(false);
    expect(first.contentType).toBe("audio/ogg");
    const second = await svc.synthesize("hello there", "en-ryan-low");
    expect(second.cached).toBe(true);
    expect(provider.calls).toHaveLength(1);
  });

  it("regenerates for edited text — cache keys bind exact content (FR-010)", async () => {
    const provider = fakeTtsProvider();
    const svc = new TtsService(settings(), provider, cacheDir(), fakeTranscode);
    await svc.synthesize("version one", "en-ryan-low");
    await svc.synthesize("version two", "en-ryan-low");
    expect(provider.calls).toHaveLength(2);
  });

  it("rejects unknown voices, empty and oversized input", async () => {
    const svc = new TtsService(settings(), fakeTtsProvider(), cacheDir(), fakeTranscode);
    await expect(svc.synthesize("text", "no-such-voice")).rejects.toMatchObject({
      code: "unknown_voice",
    });
    await expect(svc.synthesize("   ", "en-ryan-low")).rejects.toMatchObject({ code: "empty" });
    await expect(svc.synthesize("x".repeat(101), "en-ryan-low")).rejects.toMatchObject({
      code: "too_long",
    });
    await svc.synthesize("x".repeat(100), "en-ryan-low");
  });

  it("serializes generation at concurrency 1 and rejects beyond the queue bound (NFR-001)", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const calls: string[] = [];
    const provider = {
      calls,
      synthesize: async (text: string) => {
        calls.push(text);
        await gate;
        return Buffer.from("wav");
      },
    };
    const svc = new TtsService(settings({ queue: 1 }), provider, cacheDir(), fakeTranscode);
    const p1 = svc.synthesize("one", "en-ryan-low");
    const p2 = svc.synthesize("two", "en-ryan-low");
    await expect(svc.synthesize("three", "en-ryan-low")).rejects.toMatchObject({
      code: "queue_full",
    });
    release?.();
    await expect(p1).resolves.toMatchObject({ contentType: "audio/ogg" });
    release?.();
    await expect(p2).resolves.toBeDefined();
  });

  it("evicts oldest artifacts above the cache size cap (NFR-004)", async () => {
    const dir = cacheDir();
    // 16 MB cap: seed ~20 MB of artifacts in several writes.
    const big = Buffer.alloc(5 * 1024 * 1024, 1);
    const provider = fakeTtsProvider(big);
    const bigSvc = new TtsService(settings(), provider, dir, fakeTranscode);
    for (const text of ["aaaa", "bbbb", "cccc", "dddd"]) {
      await bigSvc.synthesize(text, "en-ryan-low");
    }
    const total = ttsCacheSize(dir);
    expect(total).toBeLessThanOrEqual(16 * 1024 * 1024);
    // newest artifact survives eviction
    expect(existsSync(join(dir, `${ttsCacheKey("en-ryan-low", "dddd")}.ogg`))).toBe(true);
  });

  it("propagates provider failure as a bounded error (NFR-007)", async () => {
    const failing = {
      async synthesize(): Promise<Buffer> {
        throw new TtsError("unavailable", "piper runtime not available");
      },
    };
    const svc = new TtsService(settings(), failing, cacheDir(), fakeTranscode);
    await expect(svc.synthesize("hello", "en-ryan-low")).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});

function ttsCacheSize(dir: string): number {
  let total = 0;
  for (const name of require_readdir(dir)) total += name.bytes;
  return total;
}

function require_readdir(dir: string): { bytes: number }[] {
  return readdirSync(dir).map((n) => ({ bytes: statSync(join(dir, n)).size }));
}

function fakeSpawn(exitCode: number, writes: Record<string, string> = {}) {
  const invocations: { cmd: string; args: string[] }[] = [];
  const impl = (cmd: string, args: string[]) => {
    invocations.push({ cmd, args: [...args] });
    const child = new EventEmitter() as EventEmitter & { kill: () => void };
    child.kill = () => {};
    queueMicrotask(() => {
      const outIdx = args.indexOf("-f");
      const target = outIdx >= 0 ? args[outIdx + 1] : undefined;
      if (target) {
        const content = writes["-f"] ?? "wav";
        mkdirSync(join(target, ".."), { recursive: true });
        writeFileSync(target, content);
      }
      child.emit("exit", exitCode);
    });
    return child;
  };
  return { impl: impl as never, invocations };
}

describe("PiperTtsProvider", () => {
  // Clone + re-pin: tests write fake artifacts, so the pins must match the fakes.
  const baseVoice = DEFAULT_TTS_VOICES.find((v) => v.id === "de-pavoque-low");
  if (!baseVoice) throw new Error("default catalog changed");
  const voice: TtsVoiceConfig = { ...baseVoice };

  it("invokes python3 -m piper_tts argv-only with data dir, voice and output (no shell)", async () => {
    const voicesDir = mkdtempSync(join(tmpdir(), "piper-voices-"));
    seedVoiceFiles(voicesDir, voice);
    const spawn = fakeSpawn(0);
    const provider = new PiperTtsProvider(voicesDir, 5000, spawn.impl);
    const wav = await provider.synthesize("Guten Tag", voice);
    expect(wav.toString()).toBe("wav");
    expect(spawn.invocations).toHaveLength(1);
    const { cmd, args } = spawn.invocations[0] as { cmd: string; args: string[] };
    expect(cmd).toBe("python3");
    expect(args.slice(0, 2)).toEqual(["-m", "piper_tts"]);
    expect(args).toContain("--data-dir");
    expect(args).toContain("de_DE-pavoque-low");
    expect(args[args.length - 1]).toBe("Guten Tag");
    expect(args[args.length - 2]).toBe("--");
  });

  it("accepts pre-seeded voice files after hash verification (NFR-003)", async () => {
    const voicesDir = mkdtempSync(join(tmpdir(), "piper-voices-"));
    seedVoiceFiles(voicesDir, voice);
    const spawn = fakeSpawn(0);
    // fetchImpl that must never be called: everything is pre-seeded.
    const provider = new PiperTtsProvider(voicesDir, 5000, spawn.impl, (() => {
      throw new Error("unexpected download");
    }) as never);
    await provider.synthesize("Hallo", voice);
    expect(spawn.invocations).toHaveLength(1);
  });

  it("downloads missing voice files and rejects integrity mismatches (NFR-003)", async () => {
    const voicesDir = mkdtempSync(join(tmpdir(), "piper-voices-"));
    const downloads: string[] = [];
    const fetchImpl = (async (url: string) => {
      downloads.push(url);
      // Wrong content on purpose — the hash can never match.
      return new Response("wrong-bytes", { status: 200 });
    }) as never;
    const provider = new PiperTtsProvider(voicesDir, 5000, fakeSpawn(0).impl, fetchImpl);
    await expect(provider.synthesize("Hallo", voice)).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(downloads.length).toBeGreaterThan(0);
    // no partial artifacts left behind
    expect(existsSync(join(voicesDir, "de_DE-pavoque-low.onnx"))).toBe(false);
  });

  it("maps non-zero piper exits and spawn errors to bounded errors", async () => {
    const voicesDir = mkdtempSync(join(tmpdir(), "piper-voices-"));
    seedVoiceFiles(voicesDir, voice);
    const failing = new PiperTtsProvider(voicesDir, 5000, fakeSpawn(1).impl);
    await expect(failing.synthesize("Hallo", voice)).rejects.toMatchObject({
      code: "generation_failed",
    });
    const missing = new PiperTtsProvider(voicesDir, 5000, (() => {
      throw new Error("ENOENT");
    }) as never);
    await expect(missing.synthesize("Hallo", voice)).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});

/** Writes voice artifacts with correct content so their sha256 matches the pin. */
function seedVoiceFiles(dir: string, voice: (typeof DEFAULT_TTS_VOICES)[number]) {
  mkdirSync(dir, { recursive: true });
  const name = voice.url
    .split("/")
    .pop()!
    .replace(/\.onnx$/, "");
  // The test pins are real; generating content with a matching sha256 is impossible —
  // so we re-pin the test voice to the hashes of the content we write.
  const onnx = Buffer.from(`fake-onnx-${voice.id}`);
  const json = Buffer.from("{}");
  voice.sha256 = createHash("sha256").update(onnx).digest("hex");
  voice.jsonSha256 = createHash("sha256").update(json).digest("hex");
  writeFileSync(join(dir, `${name}.onnx`), onnx);
  writeFileSync(join(dir, `${name}.onnx.json`), json);
}

describe("transcodeOpus", () => {
  it("falls back to wav when ffmpeg is unavailable (plan decision 2)", async () => {
    const wav = Buffer.from("wav-data");
    const result = await transcodeOpus(wav, 2000, (() => {
      throw new Error("ENOENT");
    }) as never);
    expect(result.contentType).toBe("audio/wav");
    expect(result.audio).toBe(wav);
  });

  it("returns opus when ffmpeg succeeds", async () => {
    const spawn = ffmpegSpawn(0);
    const result = await transcodeOpus(Buffer.from("wav-data"), 2000, spawn.impl);
    expect(result.contentType).toBe("audio/ogg");
  });
});

function ffmpegSpawn(exitCode: number) {
  const impl = (_cmd: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & { kill: () => void };
    child.kill = () => {};
    queueMicrotask(() => {
      const output = args[args.length - 1];
      if (output) writeFileSync(output, "ogg-data");
      child.emit("exit", exitCode);
    });
    return child;
  };
  return { impl: impl as never };
}

describe("ttsCacheSeed test hook", () => {
  it("seeds artifacts readable through the service cache", async () => {
    const dir = cacheDir();
    ttsCacheSeed(dir, "en-ryan-low", "seeded text", Buffer.from("seeded"));
    const provider = fakeTtsProvider();
    const svc = new TtsService(settings(), provider, dir, fakeTranscode);
    const result = await svc.synthesize("seeded text", "en-ryan-low");
    expect(result.cached).toBe(true);
    expect(result.audio.toString()).toBe("seeded");
    expect(provider.calls).toHaveLength(0);
  });
});
