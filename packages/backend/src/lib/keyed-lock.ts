import { AsyncLocalStorage } from 'node:async_hooks';

type Queues = Map<string, Promise<void>>;

interface Claim {
  refusal: () => Error;
  // what the task of a hold() runs itself; the hold has the place in the common queue
  own: Queues;
}

async function enqueue<T>(queues: Queues, key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  queues.set(key, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

export class KeyedLock {
  private readonly tails: Queues = new Map();
  private readonly claims = new Map<string, Claim>();
  // the claims of every hold() the current code runs in, also of those that have ended since
  private readonly held = new AsyncLocalStorage<readonly Claim[]>();

  // For a task that nothing may queue up behind: until the returned function is called, assertFree throws `refusal`.
  // run() itself goes on working, so the task and its own steps are not shut out, and what was queued before runs first.
  claim(key: string, refusal: () => Error): () => void {
    return this.take(key, { refusal, own: new Map() });
  }

  // claim() and run() in one, for a task made of steps that take the lock and check assertFree themselves. It waits for
  // its turn once and keeps it until the end: run() from inside the task only queues behind other steps of the task,
  // run() from anywhere else waits until all of it is done. The claim is set before the first await.
  async hold<T>(key: string, refusal: () => Error, task: () => Promise<T>): Promise<T> {
    const claim: Claim = { refusal, own: new Map() };
    const release = this.take(key, claim);
    try {
      return await enqueue(this.tails, key, () =>
        this.held.run([...(this.held.getStore() ?? []), claim], async () => {
          try {
            return await task();
          } finally {
            // steps the task did not wait for; the claim ends in the same moment, so that no new one can join them
            for (let last = claim.own.get(key); last !== undefined; last = claim.own.get(key)) await last;
            release();
          }
        }),
      );
    } finally {
      release();
    }
  }

  private take(key: string, claim: Claim): () => void {
    // not assertFree, which the task of a hold() passes: a second claim of its own would replace the first one
    const current = this.claims.get(key);
    if (current !== undefined) throw current.refusal();
    this.claims.set(key, claim);
    return () => {
      if (this.claims.get(key) === claim) this.claims.delete(key);
    };
  }

  // the active claim on `key`, if the current code runs inside its hold()
  private inside(key: string): Claim | undefined {
    const claim = this.claims.get(key);
    return claim !== undefined && this.held.getStore()?.includes(claim) === true ? claim : undefined;
  }

  isClaimed(key: string): boolean {
    return this.claims.has(key);
  }

  // Call it without an await before the task is recorded as running or queued with run(), or a claim can slip in between
  assertFree(key: string): void {
    const claim = this.claims.get(key);
    if (claim !== undefined && this.inside(key) === undefined) throw claim.refusal();
  }

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    return enqueue(this.inside(key)?.own ?? this.tails, key, task);
  }
}
