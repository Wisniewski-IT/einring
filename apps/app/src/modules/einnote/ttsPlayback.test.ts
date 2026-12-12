import { describe, expect, it, vi } from "vitest";
import { type AudioLike, type PlaybackSnapshot, TtsPlaybackController } from "./ttsPlayback";

class FakeAudio implements AudioLike {
  static instances: FakeAudio[] = [];
  src = "";
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  played = false;
  paused = false;
  constructor() {
    FakeAudio.instances.push(this);
  }
  play() {
    this.played = true;
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  end() {
    this.onended?.();
  }
}

function harness(fetchImpl?: (text: string) => Promise<Blob>) {
  FakeAudio.instances = [];
  const snapshots: PlaybackSnapshot[] = [];
  const revoked: string[] = [];
  const created: string[] = [];
  let counter = 0;
  const controller = new TtsPlaybackController({
    fetchAudio: fetchImpl ?? (async (text) => new Blob([text])),
    createAudio: () => new FakeAudio(),
    onChange: (snap) => snapshots.push(snap),
    createObjectUrl: () => {
      counter += 1;
      created.push(`blob:${counter}`);
      return `blob:${counter}`;
    },
    revokeObjectUrl: (url) => revoked.push(url),
  });
  return { controller, snapshots, revoked, created, last: () => snapshots[snapshots.length - 1] };
}

function inst(i: number): FakeAudio {
  const audio = FakeAudio.instances[i];
  if (!audio) throw new Error(`no audio instance ${i}`);
  return audio;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("TtsPlaybackController", () => {
  it("plays a queue sequentially and returns to idle at the end (FR-001)", async () => {
    const { controller, last } = harness();
    controller.playBlocks(["one", "two", "three"]);
    await tick();
    expect(last()).toMatchObject({ state: "playing", blockIndex: 0, queueLength: 3 });
    const first = inst(0);
    first.end();
    await tick();
    expect(last()).toMatchObject({ state: "playing", blockIndex: 1 });
    inst(1).end();
    await tick();
    expect(last()).toMatchObject({ state: "playing", blockIndex: 2 });
    inst(2).end();
    await tick();
    expect(last()).toMatchObject({ state: "idle", blockIndex: null });
  });

  it("pause halts and resume continues at the same position", async () => {
    const { controller, last } = harness();
    controller.playBlocks(["one", "two"]);
    await tick();
    controller.pause();
    const audio = inst(0);
    expect(audio.paused).toBe(true);
    expect(last()).toMatchObject({ state: "paused", blockIndex: 0 });
    controller.resume();
    expect(last()).toMatchObject({ state: "playing", blockIndex: 0 });
    expect(audio.played).toBe(true);
  });

  it("stop resets the queue — a later play starts from the beginning (FR-001)", async () => {
    const { controller, last } = harness();
    controller.playBlocks(["one", "two"]);
    await tick();
    inst(0).end();
    await tick();
    controller.stop();
    expect(last()).toMatchObject({ state: "idle" });
    controller.playBlocks(["one", "two"]);
    await tick();
    expect(last()).toMatchObject({ state: "playing", blockIndex: 0 });
  });

  it("starting playback replaces any active playback — never overlapping (FR-002)", async () => {
    const { controller, last } = harness();
    controller.playBlocks(["first note"]);
    await tick();
    const firstAudio = inst(0);
    controller.playBlocks(["passage"]);
    await tick();
    expect(firstAudio.paused).toBe(true);
    expect(firstAudio.onended).toBeNull();
    expect(last()).toMatchObject({ state: "playing", blockIndex: 0, queueLength: 1 });
    // a stale end event from the replaced stream must not advance the new queue
    firstAudio.end();
    await tick();
    expect(last()).toMatchObject({ state: "playing", blockIndex: 0 });
  });

  it("surfaces fetch failures as error state (NFR-007)", async () => {
    const { controller, last } = harness(async () => {
      throw new Error("generation failed");
    });
    controller.playBlocks(["broken"]);
    await tick();
    expect(last()).toMatchObject({ state: "error" });
  });

  it("destroy stops playback and ignores late events (FR-012)", async () => {
    const { controller, last } = harness();
    controller.playBlocks(["one"]);
    await tick();
    const audio = inst(0);
    controller.destroy();
    expect(audio.paused).toBe(true);
    expect(last()).toMatchObject({ state: "idle" });
    audio.end();
    await tick();
    expect(last()).toMatchObject({ state: "idle" });
  });

  it("revokes object urls of replaced and completed streams", async () => {
    const { controller, revoked } = harness();
    controller.playBlocks(["one", "two"]);
    await tick();
    inst(0).end();
    await tick();
    expect(revoked).toContain("blob:1");
    controller.playBlocks(["restart"]);
    await tick();
    expect(revoked.length).toBeGreaterThanOrEqual(2);
  });

  it("ignores empty queues", async () => {
    const { controller, last } = harness();
    controller.playBlocks([]);
    await tick();
    expect(last()).toBeUndefined();
    expect(controller.state.state).toBe("idle");
  });
});
