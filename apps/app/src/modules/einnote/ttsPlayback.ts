export type PlaybackState = "idle" | "loading" | "playing" | "paused" | "error";

export interface PlaybackSnapshot {
  state: PlaybackState;
  /** Index of the block currently loaded/playing within the active queue. */
  blockIndex: number | null;
  /** Number of blocks in the active queue. */
  queueLength: number;
}

const IDLE: PlaybackSnapshot = { state: "idle", blockIndex: null, queueLength: 0 };

/** Minimal audio-element surface so tests can inject a fake. */
export interface AudioLike {
  src: string;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  play(): Promise<void> | void;
  pause(): void;
}

export interface TtsPlaybackOptions {
  /** Fetches synthesized audio for one block of text. */
  fetchAudio: (text: string) => Promise<Blob>;
  /** Audio element factory — defaults to the platform `Audio`. */
  createAudio?: () => AudioLike;
  onChange?: (snapshot: PlaybackSnapshot) => void;
  /** Object-URL hooks injected for tests. */
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
}

/**
 * Editor-bound playback controller (FR-001, FR-002, FR-012): exactly one
 * audible stream at a time — starting playback replaces anything in progress.
 * Pause/resume continue at the paused position; stop resets the queue so the
 * next play starts from the beginning. `destroy()` halts everything and is
 * wired to editor close/unmount.
 */
export class TtsPlaybackController {
  private audio: AudioLike | null = null;
  private queue: string[] = [];
  private index = 0;
  private snapshot: PlaybackSnapshot = IDLE;
  private objectUrl: string | null = null;
  private generation = 0;
  private destroyed = false;

  constructor(private options: TtsPlaybackOptions) {}

  get state(): PlaybackSnapshot {
    return this.snapshot;
  }

  /** Plays a sequence of text blocks from the start; a single-entry list is
   * passage playback. Replaces any active playback (FR-002). */
  playBlocks(texts: string[], startAt = 0): void {
    if (this.destroyed || texts.length === 0) return;
    this.haltAudio();
    this.queue = texts;
    this.index = startAt;
    this.generation += 1;
    void this.loadCurrent(this.generation);
  }

  pause(): void {
    if (this.snapshot.state !== "playing") return;
    this.audio?.pause();
    this.emit({ ...this.snapshot, state: "paused" });
  }

  resume(): void {
    if (this.snapshot.state !== "paused" || !this.audio) return;
    void this.audio.play();
    this.emit({ ...this.snapshot, state: "playing" });
  }

  /** Stop resets to the beginning: a later play starts the queue over (FR-001). */
  stop(): void {
    this.haltAudio();
    this.queue = [];
    this.index = 0;
    this.generation += 1;
    this.emit(IDLE);
  }

  destroy(): void {
    this.destroyed = true;
    this.haltAudio();
    this.queue = [];
    this.generation += 1;
    this.emit(IDLE);
  }

  private haltAudio(): void {
    if (this.audio) {
      this.audio.onended = null;
      this.audio.onerror = null;
      this.audio.pause();
      this.audio = null;
    }
    if (this.objectUrl) {
      this.options.revokeObjectUrl?.(this.objectUrl);
      this.objectUrl = null;
    }
  }

  private async loadCurrent(gen: number): Promise<void> {
    const text = this.queue[this.index];
    if (text === undefined) {
      this.emit(IDLE);
      return;
    }
    this.emit({ state: "loading", blockIndex: this.index, queueLength: this.queue.length });
    let blob: Blob;
    try {
      blob = await this.options.fetchAudio(text);
    } catch {
      if (gen === this.generation && !this.destroyed) {
        this.emit({ state: "error", blockIndex: this.index, queueLength: this.queue.length });
      }
      return;
    }
    if (gen !== this.generation || this.destroyed) return;
    const createUrl = this.options.createObjectUrl ?? ((b: Blob) => URL.createObjectURL(b));
    const revoke = this.options.revokeObjectUrl ?? ((u: string) => URL.revokeObjectURL(u));
    this.objectUrl = createUrl(blob);
    const audio = (this.options.createAudio ?? (() => new Audio() as unknown as AudioLike))();
    this.audio = audio;
    audio.onended = () => {
      if (gen !== this.generation || this.destroyed) return;
      revoke(this.objectUrl ?? "");
      this.objectUrl = null;
      this.index += 1;
      if (this.index >= this.queue.length) {
        this.queue = [];
        this.index = 0;
        this.emit(IDLE);
      } else {
        void this.loadCurrent(gen);
      }
    };
    audio.onerror = () => {
      if (gen === this.generation && !this.destroyed) {
        this.emit({ state: "error", blockIndex: this.index, queueLength: this.queue.length });
      }
    };
    audio.src = this.objectUrl;
    this.emit({ state: "playing", blockIndex: this.index, queueLength: this.queue.length });
    try {
      await audio.play();
    } catch {
      if (gen === this.generation && !this.destroyed) {
        this.emit({ state: "error", blockIndex: this.index, queueLength: this.queue.length });
      }
    }
  }

  private emit(snapshot: PlaybackSnapshot): void {
    this.snapshot = snapshot;
    this.options.onChange?.(snapshot);
  }
}
