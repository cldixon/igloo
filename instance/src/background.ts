import { describe } from "./util.ts";

/** Work that outlives the request that started it. The server waits for it before stopping. */
export class Background {
  private readonly running = new Set<Promise<unknown>>();

  /** Failures are logged; nobody is waiting to hear them. */
  run(name: string, work: () => Promise<unknown>): Promise<void> {
    const task = work().then(
      () => {},
      (error) => console.error(`${name} failed: ${describe(error)}`),
    );
    this.running.add(task);
    void task.then(() => this.running.delete(task));
    return task;
  }

  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running);
  }
}

/** Runs jobs a few at a time, in the order they came. */
export class Queue {
  private readonly waiting: (() => Promise<void>)[] = [];
  private stopped = false;
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly concurrency: number) {}

  add<T>(work: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.waiting.push(() => work().then(resolve, reject));
      this.next();
    });
  }

  /** Finish what is running and start nothing more. The rest is resumed on the next start. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.waiting.length = 0;
    await Promise.all(this.running);
  }

  private next() {
    if (this.stopped || this.running.size >= this.concurrency) return;
    const job = this.waiting.shift();
    if (!job) return;
    const run = job().finally(() => {
      this.running.delete(run);
      this.next();
    });
    this.running.add(run);
  }
}
