/** Latest-wins mirror-write queue. `flush()` waits for the active write plus queued newest content. */
export class MirrorWriteQueue {
  private pending: string | null = null;
  private processing: Promise<void> | null = null;
  private rev: number | null = null;
  private failed = false;

  constructor(private readonly write: (content: string, mirrorRev: number) => Promise<number>) {}

  get error(): boolean {
    return this.failed;
  }

  /** Reset after changing notes or after the user deliberately discarded local mirror content. */
  reset(baseRev: number | null): void {
    this.pending = null;
    this.rev = baseRev;
    this.failed = false;
  }

  enqueue(content: string, baseRev: number): Promise<void> {
    if (this.rev === null) this.rev = baseRev;
    this.pending = content;
    if (!this.failed && !this.processing) this.processing = this.run();
    return this.flush();
  }

  flush(): Promise<void> {
    return this.processing ?? Promise.resolve();
  }

  private async run(): Promise<void> {
    try {
      while (this.pending !== null) {
        const content = this.pending;
        this.pending = null;
        if (this.rev === null) throw new Error("missing mirror revision");
        this.rev = await this.write(content, this.rev);
      }
    } catch (err) {
      this.failed = true;
      throw err;
    } finally {
      this.processing = null;
    }
  }
}
