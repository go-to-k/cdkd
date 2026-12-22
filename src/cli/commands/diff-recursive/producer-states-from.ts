import type { CrossStackRead } from '../../../deployment/intrinsic-resolver/context.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';

/**
 * `backend` with its `getState` answered first from the producer states this
 * diff's own resolution already read (go-to-k/cdkd#8832's preview re-resolves
 * the same `Fn::ImportValue` nodes and must not read them again).
 */
export function producerStatesFrom(
  reads: ReadonlyMap<string, CrossStackRead>,
  backend: S3StateBackend
): S3StateBackend {
  const getState: S3StateBackend['getState'] = (stackName, region, ...rest) => {
    for (const read of reads.values()) {
      if (read.state !== undefined && read.stackName === stackName && read.region === region) {
        // Read-only: the preview never writes, so no etag is needed.
        return Promise.resolve({ state: read.state, etag: '' });
      }
    }
    return backend.getState(stackName, region, ...rest);
  };
  return new Proxy(backend, {
    get: (target, key, receiver) =>
      key === 'getState' ? getState : Reflect.get(target, key, receiver),
  });
}
