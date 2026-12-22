import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

async function spyAll(load: () => Promise<Record<string, unknown>>) {
  const actual = await load();
  return Object.fromEntries(
    Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? vi.fn() : v])
  );
}

vi.mock('../../../src/provisioning/providers/pipes/create.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/pipes/settle.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/pipes/update.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/pipes/delete.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/pipes/identity.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/pipes/read-state.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);

import { PipesPipeProvider } from '../../../src/provisioning/providers/pipes-provider.js';
import * as create from '../../../src/provisioning/providers/pipes/create.js';
import * as settle from '../../../src/provisioning/providers/pipes/settle.js';
import * as update from '../../../src/provisioning/providers/pipes/update.js';
import * as del from '../../../src/provisioning/providers/pipes/delete.js';
import * as identity from '../../../src/provisioning/providers/pipes/identity.js';
import * as readState from '../../../src/provisioning/providers/pipes/read-state.js';

type Module = Record<string, unknown>;

/**
 * [class method, companion module, moved function, moved function's arity minus `this` (not the
 * delegator's)]
 */
const DELEGATORS: ReadonlyArray<readonly [string, Module, string, number]> = [
  ['create', create, 'create', 4],
  ['refuseCreate', create, 'createPreflight', 4],
  ['retireFailedCreate', create, 'retireFailedCreate', 7],
  ['waitForSettled', settle, 'waitForSettled', 6],
  ['update', update, 'update', 6],
  ['delete', del, 'deleteImpl', 5],
  ['isSameResource', identity, 'isSameResource', 4],
  ['resourceIdentity', identity, 'resourceIdentity', 3],
  ['getAttribute', readState, 'getAttribute', 4],
  ['readCurrentState', readState, 'readCurrentState', 3],
  ['import', readState, 'importImpl', 1],
  ['unsettledInTransition', readState, 'unsettledInTransition', 4],
  ['readUnsettled', readState, 'readUnsettled', 4],
];

const MODULES: Module[] = [create, settle, update, del, identity, readState];

const allSpies = (): ReturnType<typeof vi.fn>[] =>
  MODULES.flatMap((m) =>
    Object.values(m).filter((v): v is ReturnType<typeof vi.fn> => vi.isMockFunction(v))
  );

describe('PipesPipeProvider delegators hand every argument to the moved body', () => {
  beforeEach(() => {
    for (const spy of allSpies()) spy.mockReset();
  });

  it('covers every delegator the class has', () => {
    const own = Object.getOwnPropertyNames(PipesPipeProvider.prototype).filter(
      (name) =>
        name !== 'constructor' &&
        /\breturn [\w$.]+\.call\(\s*this\b/.test(
          String((PipesPipeProvider.prototype as unknown as Module)[name])
        )
    );
    expect(Object.getOwnPropertyNames(PipesPipeProvider.prototype).length).toBe(
      // 15 = the constructor plus the class's own non-delegator methods.
      own.length + 15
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
      const provider = new PipesPipeProvider();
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
