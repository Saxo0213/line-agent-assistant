export interface RuntimeSettings<T extends object> {
  get<K extends keyof T>(key: K): T[K];
  set<K extends keyof T>(key: K, value: T[K]): void;
}

/** Holds the runtime settings that the IPC dispatch replaces. A write replaces the value. A read returns the current value. */
export function createRuntimeSettings<T extends object>(initial: T): RuntimeSettings<T> {
  const values: T = { ...initial };
  return {
    get: (key) => values[key],
    set: (key, value) => { values[key] = value; },
  };
}
