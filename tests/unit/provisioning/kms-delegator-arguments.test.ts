/**
 * Table arity is the moved function's parameter count minus `this`, not the delegator's, so a
 * dropped last argument fails.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

async function spyAll(load: () => Promise<Record<string, unknown>>) {
  const actual = await load();
  return Object.fromEntries(
    Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? vi.fn() : v])
  );
}

vi.mock('../../../src/provisioning/providers/kms/key-create.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/kms/key-update.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/kms/delete.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/kms/alias.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/kms/read-state.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/kms/create-preflight.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);

import { KMSProvider } from '../../../src/provisioning/providers/kms-provider.js';
import * as keyCreate from '../../../src/provisioning/providers/kms/key-create.js';
import * as keyUpdate from '../../../src/provisioning/providers/kms/key-update.js';
import * as del from '../../../src/provisioning/providers/kms/delete.js';
import * as alias from '../../../src/provisioning/providers/kms/alias.js';
import * as readState from '../../../src/provisioning/providers/kms/read-state.js';
import * as createPreflight from '../../../src/provisioning/providers/kms/create-preflight.js';

type Module = Record<string, unknown>;

const MODULES: readonly Module[] = [keyCreate, keyUpdate, del, alias, readState, createPreflight];

const DELEGATORS: ReadonlyArray<readonly [string, Module, string, number]> = [
  ['createKey', keyCreate, 'createKey', 4],
  ['regionArg', keyCreate, 'regionArg', 1],
  ['resumeKeyFromFailedAttempt', keyCreate, 'resumeKeyFromFailedAttempt', 3],
  ['reportPossibleOrphanKeys', keyCreate, 'reportPossibleOrphanKeys', 3],
  ['updateKey', keyUpdate, 'updateKey', 6],
  ['liveKeyMatches', keyUpdate, 'liveKeyMatches', 4],
  ['sendRotation', keyUpdate, 'sendRotation', 5],
  ['defaultKeyPolicy', keyUpdate, 'defaultKeyPolicy', 1],
  ['applyTagDiff', keyUpdate, 'applyTagDiff', 5],
  ['deleteKey', del, 'deleteKey', 5],
  ['deleteAlias', del, 'deleteAlias', 4],
  ['createAlias', alias, 'createAlias', 4],
  ['updateAlias', alias, 'updateAlias', 5],
  ['readCurrentStateKey', readState, 'readCurrentStateKey', 4],
  ['readCurrentStateAlias', readState, 'readCurrentStateAlias', 1],
  ['import', readState, 'importImpl', 1],
  ['refuseCreate', createPreflight, 'createPreflight', 4],
];

const allSpies = (): ReturnType<typeof vi.fn>[] =>
  MODULES.flatMap((m) =>
    Object.values(m).filter((v): v is ReturnType<typeof vi.fn> => vi.isMockFunction(v))
  );

describe('KMSProvider delegators hand every argument to the moved body', () => {
  beforeEach(() => {
    for (const spy of allSpies()) spy.mockReset();
  });

  it('covers every delegator the class has', () => {
    const own = Object.getOwnPropertyNames(KMSProvider.prototype).filter(
      (name) =>
        name !== 'constructor' &&
        /\breturn [\w$.]+\.call\(\s*this\b/.test(
          String((KMSProvider.prototype as unknown as Module)[name])
        )
    );
    expect(Object.getOwnPropertyNames(KMSProvider.prototype).length).toBe(
      // constructor, wrapCaughtError, getClient, getCreateClient, create, update, delete,
      // readCurrentState, getDriftUnknownPaths, readResourceAbsence, getDriftReadbackKeys
      own.length + 11
    );
    expect(own.sort()).toEqual(DELEGATORS.map(([name]) => name).sort());
  });

  it('every moved function the companions export is reached by a delegator', () => {
    for (const mod of MODULES) {
      const named = DELEGATORS.filter(([, m]) => m === mod).map(([, , fn]) => fn);
      const exported = Object.keys(mod).filter((k) => vi.isMockFunction(mod[k]));
      expect(exported.sort()).toEqual(named.sort());
    }
  });

  for (const [method, mod, fn, arity] of DELEGATORS) {
    it(`${method} forwards ${arity} argument(s) in order to ${fn} and returns its result`, () => {
      const provider = new KMSProvider();
      const target = mod[fn] as ReturnType<typeof vi.fn>;
      const result = Symbol(`${fn} result`);
      target.mockReturnValue(result);
      const args = Array.from({ length: arity }, (_, i) => Symbol(`${method} arg ${i}`));

      const returned = (provider as unknown as Record<string, (...a: unknown[]) => unknown>)[
        method
      ]!(...args);

      expect(returned).toBe(result);
      expect(target).toHaveBeenCalledTimes(1);
      expect(target.mock.calls[0]).toEqual(args);
      expect(target.mock.contexts[0]).toBe(provider);
      for (const spy of allSpies()) if (spy !== target) expect(spy).not.toHaveBeenCalled();
    });
  }
});
