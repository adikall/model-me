/** Work with the same key runs one after the other; work with another key does not wait for it. */
export interface Turns {
  /** Runs `work` when everything that came before it under this key is done, however that ended. */
  take<T>(key: string, work: () => Promise<T>): Promise<T>;
  /** How many keys somebody is working on or waiting for. */
  size(): number;
}

/** Turns inside this process only: another instance has its own. */
export function createTurns(): Turns {
  const last = new Map<string, Promise<void>>();
  return {
    take: (key, work) => {
      const mine = (last.get(key) ?? Promise.resolve()).then(work);
      const over = (): void => {
        if (last.get(key) === done) last.delete(key);
      };
      const done: Promise<void> = mine.then(over, over);
      last.set(key, done);
      return mine;
    },
    size: () => last.size,
  };
}
