import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

async function spyAll(load: () => Promise<Record<string, unknown>>) {
  const actual = await load();
  return Object.fromEntries(
    Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? vi.fn() : v])
  );
}

vi.mock('../../../src/provisioning/providers/rds-dbproxy-targetgroup/create.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/rds-dbproxy-targetgroup/update.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/rds-dbproxy-targetgroup/delete.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/rds-dbproxy-targetgroup/read-state.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);

import { RDSDBProxyTargetGroupProvider } from '../../../src/provisioning/providers/rds-dbproxy-targetgroup-provider.js';
import * as create from '../../../src/provisioning/providers/rds-dbproxy-targetgroup/create.js';
import * as update from '../../../src/provisioning/providers/rds-dbproxy-targetgroup/update.js';
import * as del from '../../../src/provisioning/providers/rds-dbproxy-targetgroup/delete.js';
import * as readState from '../../../src/provisioning/providers/rds-dbproxy-targetgroup/read-state.js';

type Module = Record<string, unknown>;

/** Arity is the moved function's (minus `this`), so a delegator dropping its last argument fails. */
const DELEGATORS: ReadonlyArray<readonly [string, Module, string, number]> = [
  ['create', create, 'create', 4],
  ['refuseCreate', create, 'createPreflight', 4],
  ['update', update, 'update', 6],
  ['delete', del, 'deleteImpl', 5],
  ['readCurrentState', readState, 'readCurrentState', 4],
  ['import', readState, 'importImpl', 1],
];

const allSpies = (): ReturnType<typeof vi.fn>[] =>
  [create, update, del, readState].flatMap((m) =>
    Object.values(m as Module).filter((v): v is ReturnType<typeof vi.fn> => vi.isMockFunction(v))
  );

describe('RDSDBProxyTargetGroupProvider delegators hand every argument to the moved body', () => {
  beforeEach(() => {
    for (const spy of allSpies()) spy.mockReset();
  });

  it('covers every delegator the class has', () => {
    const own = Object.getOwnPropertyNames(RDSDBProxyTargetGroupProvider.prototype).filter(
      (name) =>
        name !== 'constructor' &&
        /\breturn [\w$.]+\.call\(\s*this\b/.test(
          String((RDSDBProxyTargetGroupProvider.prototype as unknown as Module)[name])
        )
    );
    expect(Object.getOwnPropertyNames(RDSDBProxyTargetGroupProvider.prototype).length).toBe(
      // +9: constructor, getClient, getCreateClient, getAttribute, getDriftReadbackKeys, wrapError and three other
      // class methods.
      own.length + 9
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
      const provider = new RDSDBProxyTargetGroupProvider();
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
