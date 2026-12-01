import type { S3StateBackend } from '../../../state/s3-state-backend.js';

/**
 * A view of `backend` whose READ-ONLY `getState` answers each
 * `(stackName, region)` once per `cdkd diff` run (go-to-k/cdkd#7409): the
 * resolver's heal of a nested row no deploy judged reads the child's state,
 * and the `--recursive` walk then loads the same child; a cross-stack read of
 * a producer this run already diffed reads its record again. One GET serves
 * both. Each caller gets its own copy (`loadStateOrEmpty` repairs the record
 * it is handed in place). A failed read is not cached, and a read that may
 * write later (no `readOnly`) passes through. `cdkd diff` writes nothing, so
 * a record cannot change under the cache within the run.
 */
export function withReadOnceStateReads(backend: S3StateBackend): S3StateBackend {
  const reads = new Map<string, ReturnType<S3StateBackend['getState']>>();
  const getState: S3StateBackend['getState'] = (stackName, region, options) => {
    if (options?.readOnly !== true) return backend.getState(stackName, region, options);
    const key = JSON.stringify([stackName, region]);
    let read = reads.get(key);
    if (read === undefined) {
      read = backend.getState(stackName, region, options);
      reads.set(key, read);
      read.catch(() => reads.delete(key));
    }
    return read.then((data) => (data === null ? null : structuredClone(data)));
  };
  return new Proxy(backend, {
    get(target, property) {
      if (property === 'getState') return getState;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}
