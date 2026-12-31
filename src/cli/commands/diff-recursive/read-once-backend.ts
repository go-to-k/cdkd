import type { S3StateBackend } from '../../../state/s3-state-backend.js';

/**
 * Safe only over a phase that writes no state: a whole diff, or one resolve pass. Each caller
 * needs a copy: `loadStateOrEmpty` mutates it.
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
  // Without an exports index, every `Fn::ImportValue` asks for the whole listing.
  let listing: ReturnType<S3StateBackend['listStacks']> | undefined;
  const listStacks: S3StateBackend['listStacks'] = (namePrefix = '') => {
    if (namePrefix !== '') return backend.listStacks(namePrefix);
    if (listing === undefined) {
      const pending = backend.listStacks();
      listing = pending;
      pending.catch(() => {
        if (listing === pending) listing = undefined;
      });
    }
    return listing.then((refs) => refs.map((ref) => ({ ...ref })));
  };
  return new Proxy(backend, {
    get(target, property) {
      if (property === 'getState') return getState;
      if (property === 'listStacks') return listStacks;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}
