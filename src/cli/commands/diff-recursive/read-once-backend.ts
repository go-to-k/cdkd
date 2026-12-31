import type { S3StateBackend } from '../../../state/s3-state-backend.js';

/**
 * Safe only over a phase that writes no state: a whole diff, or one resolve pass. Each caller
 * needs a copy: `loadStateOrEmpty` mutates it.
 */
export function withReadOnceStateReads(backend: S3StateBackend): S3StateBackend {
  return overridden(backend, { getState: readOnceGetState(backend) });
}

/**
 * Also shares the bucket listing, which each `Fn::ImportValue` asks for without an exports index.
 * Never with an exports index: a scan writes what it finds there, so it needs a fresh listing.
 */
export function withReadOnceStateScan(backend: S3StateBackend): S3StateBackend {
  let listing: ReturnType<S3StateBackend['listStacks']> | undefined;
  const listStacks: S3StateBackend['listStacks'] = async (namePrefix = '') => {
    if (namePrefix !== '') return backend.listStacks(namePrefix);
    const pending = (listing ??= backend.listStacks());
    const forget = (): void => {
      if (listing === pending) listing = undefined;
    };
    try {
      const refs = await pending;
      // A legacy record whose region could not be read is listed without one; ask again.
      if (refs.some((ref) => ref.region === undefined)) forget();
      return refs.map((ref) => ({ ...ref }));
    } catch (error) {
      forget();
      throw error;
    }
  };
  return overridden(backend, { getState: readOnceGetState(backend), listStacks });
}

function readOnceGetState(backend: S3StateBackend): S3StateBackend['getState'] {
  const reads = new Map<string, ReturnType<S3StateBackend['getState']>>();
  return (stackName, region, options) => {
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
}

function overridden(
  backend: S3StateBackend,
  members: Partial<Pick<S3StateBackend, 'getState' | 'listStacks'>>
): S3StateBackend {
  return new Proxy(backend, {
    get(target, property) {
      if (Object.hasOwn(members, property)) return members[property as keyof typeof members];
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}
