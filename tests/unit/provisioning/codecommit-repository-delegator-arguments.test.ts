/**
 * Arity is the moved function's parameter count (minus `this`), not the delegator's, so a dropped
 * last parameter fails.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

async function spyAll(load: () => Promise<Record<string, unknown>>) {
  const actual = await load();
  return Object.fromEntries(
    Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? vi.fn() : v])
  );
}

vi.mock('../../../src/provisioning/providers/codecommit-repository/create.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/codecommit-repository/update.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/codecommit-repository/delete.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/codecommit-repository/read-state.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);

import { CodeCommitRepositoryProvider } from '../../../src/provisioning/providers/codecommit-repository-provider.js';
import * as create from '../../../src/provisioning/providers/codecommit-repository/create.js';
import * as update from '../../../src/provisioning/providers/codecommit-repository/update.js';
import * as del from '../../../src/provisioning/providers/codecommit-repository/delete.js';
import * as readState from '../../../src/provisioning/providers/codecommit-repository/read-state.js';

type Module = Record<string, unknown>;

const DELEGATORS: ReadonlyArray<readonly [string, Module, string, number]> = [
  ['create', create, 'create', 4],
  ['refuseCreate', create, 'createPreflight', 4],
  ['seedInitialCommit', create, 'seedInitialCommit', 2],
  ['bestEffortDelete', create, 'bestEffortDelete', 2],
  ['update', update, 'update', 6],
  ['readDesiredLists', update, 'readDesiredLists', 4],
  ['assertRecordedHolder', update, 'assertRecordedHolder', 5],
  ['wrapHolderReadError', update, 'wrapHolderReadError', 5],
  ['readLiveTriggers', update, 'readLiveTriggers', 5],
  ['verifyRenamedRepository', update, 'verifyRenamedRepository', 5],
  ['wrapNotThisRepositoryError', update, 'wrapNotThisRepositoryError', 4],
  ['delete', del, 'deleteImpl', 5],
  ['confirmDeleteTarget', del, 'confirmDeleteTarget', 6],
  ['proceedUnconfirmed', del, 'proceedUnconfirmed', 2],
  ['readCurrentState', readState, 'readCurrentState', 5],
  ['readResourceAbsence', readState, 'readResourceAbsence', 3],
  ['recreatedCopyIdentity', readState, 'recreatedCopyIdentity', 3],
  ['import', readState, 'importImpl', 1],
];

const allSpies = (): ReturnType<typeof vi.fn>[] =>
  [create, update, del, readState].flatMap((m) =>
    Object.values(m as Module).filter((v): v is ReturnType<typeof vi.fn> => vi.isMockFunction(v))
  );

describe('CodeCommitRepositoryProvider delegators hand every argument to the moved body', () => {
  beforeEach(() => {
    for (const spy of allSpies()) spy.mockReset();
  });

  it('covers every delegator the class has', () => {
    const own = Object.getOwnPropertyNames(CodeCommitRepositoryProvider.prototype).filter(
      (name) =>
        name !== 'constructor' &&
        /\breturn [\w$.]+\.call\(\s*this\b/.test(
          String((CodeCommitRepositoryProvider.prototype as unknown as Module)[name])
        )
    );
    expect(Object.getOwnPropertyNames(CodeCommitRepositoryProvider.prototype).length).toBe(
      own.length + 15
    );
    expect(own.sort()).toEqual(DELEGATORS.map(([name]) => name).sort());
  });

  it('every moved function the companions export is reached by a delegator', () => {
    for (const mod of [create, update, del, readState] as Module[]) {
      const named = DELEGATORS.filter(([, m]) => m === mod).map(([, , fn]) => fn);
      const exported = Object.keys(mod).filter((k) => vi.isMockFunction(mod[k]));
      expect(exported.sort()).toEqual(named.sort());
    }
  });

  for (const [method, mod, fn, arity] of DELEGATORS) {
    it(`${method} forwards ${arity} argument(s) in order to ${fn} and returns its result`, () => {
      const provider = new CodeCommitRepositoryProvider();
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
