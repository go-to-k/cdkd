import type { S3StateBackend } from '../../../state/s3-state-backend.js';

/**
 * Cache is safe only because diff writes nothing. Each caller needs a copy: `loadStateOrEmpty`
 * mutates it.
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
