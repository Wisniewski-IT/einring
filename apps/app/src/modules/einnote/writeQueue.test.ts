import { describe, expect, it, vi } from "vitest";
import { MirrorWriteQueue } from "./writeQueue";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("MirrorWriteQueue", () => {
  it("serializes writes and coalesces intermediate content latest-wins", async () => {
    const first = deferred<number>();
    const write = vi
      .fn<(content: string, rev: number) => Promise<number>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementation((_content, rev) => Promise.resolve(rev + 1));
    const queue = new MirrorWriteQueue(write);

    void queue.enqueue("one", 1);
    void queue.enqueue("two", 1);
    void queue.enqueue("three", 1);
    expect(write).toHaveBeenCalledTimes(1);
    first.resolve(2);
    await queue.flush();

    expect(write.mock.calls).toEqual([
      ["one", 1],
      ["three", 2],
    ]);
  });

  it("flush waits for the active write and queued newest content", async () => {
    const first = deferred<number>();
    const write = vi
      .fn<(content: string, rev: number) => Promise<number>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementation((_content, rev) => Promise.resolve(rev + 1));
    const queue = new MirrorWriteQueue(write);
    void queue.enqueue("one", 1);
    void queue.enqueue("two", 1);

    let flushed = false;
    const flushing = queue.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    expect(flushed).toBe(false);
    first.resolve(2);
    await flushing;
    expect(flushed).toBe(true);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("surfaces a stale-write failure instead of silently continuing", async () => {
    const failure = new Error("stale");
    const write = vi.fn().mockRejectedValue(failure);
    const queue = new MirrorWriteQueue(write);
    await expect(queue.enqueue("one", 1)).rejects.toBe(failure);
    expect(queue.error).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
