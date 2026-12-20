export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly claims = new Map<string, () => Error>();

  // For a task that nothing may queue up behind: until the returned function is called, assertFree throws `refusal`.
  // run() itself goes on working, so the task and its own steps are not shut out, and what was queued before runs first.
  claim(key: string, refusal: () => Error): () => void {
    this.assertFree(key);
    this.claims.set(key, refusal);
    return () => {
      this.claims.delete(key);
    };
  }

  isClaimed(key: string): boolean {
    return this.claims.has(key);
  }

  // Call it without an await before the task is recorded as running or queued with run(), or a claim can slip in between
  assertFree(key: string): void {
    const refusal = this.claims.get(key);
    if (refusal !== undefined) throw refusal();
  }

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
