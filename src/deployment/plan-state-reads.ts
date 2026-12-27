import type { S3StateBackend } from '../state/s3-state-backend.js';

type StateRead = ReturnType<S3StateBackend['getState']>;

const otherAccountReads = new WeakMap<object, Map<string, StateRead>>();

function once(reads: Map<string, StateRead>, key: string, read: () => StateRead): StateRead {
  let pending = reads.get(key);
  if (pending === undefined) {
    pending = read();
    reads.set(key, pending);
    // The next reader asks again, as each did without the view.
    pending.catch(() => reads.delete(key));
  }
  return pending;
}

/**
 * `backend` for one plan, which resolves the same values more than once: each producer's state is
 * read once. Only a read that writes nothing back is shared.
 */
export function planStateReads(backend: S3StateBackend): S3StateBackend {
  const view = Object.create(backend) as S3StateBackend;
  const states = new Map<string, StateRead>();
  let listed: ReturnType<S3StateBackend['listStacks']> | undefined;
  view.listStacks = () => {
    if (listed === undefined) {
      listed = backend.listStacks();
      listed.catch(() => (listed = undefined));
    }
    return listed;
  };
  view.getState = (stackName, region, options) =>
    options?.readOnly === true
      ? once(states, JSON.stringify([stackName, region]), () =>
          backend.getState(stackName, region, options)
        )
      : backend.getState(stackName, region, options);
  otherAccountReads.set(view, new Map());
  return view;
}

const runViews = new WeakMap<object, S3StateBackend>();

/** The view shared by all that one run, named by `scope`, compares: each producer is read once. */
export function runStateReads(scope: object, backend: S3StateBackend): S3StateBackend {
  let view = runViews.get(scope);
  if (view === undefined) {
    view = planStateReads(backend);
    runViews.set(scope, view);
  }
  return view;
}

/** A read of another account's state, shared by the reads of one plan. */
export function readOncePerPlan(
  backend: object | undefined,
  key: readonly string[],
  read: () => StateRead
): StateRead {
  const reads = backend === undefined ? undefined : otherAccountReads.get(backend);
  return reads === undefined ? read() : once(reads, JSON.stringify(key), read);
}
