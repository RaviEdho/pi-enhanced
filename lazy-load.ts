let loadGate: Promise<void> = Promise.resolve();

/**
 * Serialize dynamic imports across subsystems so concurrent first-use loads
 * never race inside jiti's non-reentrant TypeScript evaluator.
 */
export function serializeLazyLoad<T>(load: () => Promise<T>): Promise<T> {
  const run = loadGate.then(load, load);
  loadGate = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Create a cached, retry-safe, Jiti-serialized lazy module loader.
 */
export function createLazyLoader<T>(load: () => Promise<T>): {
  load: () => Promise<T>;
  peek: () => T | undefined;
} {
  let cached: T | undefined;
  let pending: Promise<T> | undefined;
  return {
    load() {
      if (cached !== undefined) return Promise.resolve(cached);
      return pending ??= serializeLazyLoad(load).then(
        (mod) => {
          cached = mod;
          return mod;
        },
        (error) => {
          pending = undefined;
          throw error;
        },
      );
    },
    peek() {
      return cached;
    },
  };
}
