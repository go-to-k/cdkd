import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

async function spyAll(load: () => Promise<Record<string, unknown>>) {
  const actual = await load();
  return Object.fromEntries(
    Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? vi.fn() : v])
  );
}

vi.mock('../../../src/provisioning/providers/emr-instance-fleet-config/create.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/emr-instance-fleet-config/update.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/emr-instance-fleet-config/delete.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/emr-instance-fleet-config/wait.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/emr-instance-fleet-config/read-state.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);

import { EMRInstanceFleetConfigProvider } from '../../../src/provisioning/providers/emr-instance-fleet-config-provider.js';
import * as create from '../../../src/provisioning/providers/emr-instance-fleet-config/create.js';
import * as update from '../../../src/provisioning/providers/emr-instance-fleet-config/update.js';
import * as del from '../../../src/provisioning/providers/emr-instance-fleet-config/delete.js';
import * as wait from '../../../src/provisioning/providers/emr-instance-fleet-config/wait.js';
import * as readState from '../../../src/provisioning/providers/emr-instance-fleet-config/read-state.js';

type Module = Record<string, unknown>;

/** [class method, companion module, moved function, moved function's arity without `this`] */
const DELEGATORS: ReadonlyArray<readonly [string, Module, string, number]> = [
  ['create', create, 'create', 4],
  ['refuseCreate', create, 'createPreflight', 4],
  ['toInstanceFleetConfig', create, 'toInstanceFleetConfig', 1],
  ['update', update, 'update', 6],
  ['delete', del, 'deleteImpl', 5],
  ['targetCapacities', wait, 'targetCapacities', 1],
  ['waitForFleetReady', wait, 'waitForFleetReady', 8],
  ['findFleetForPoll', wait, 'findFleetForPoll', 4],
  ['readCurrentState', readState, 'readCurrentState', 4],
  ['import', readState, 'importImpl', 1],
];

const allSpies = (): ReturnType<typeof vi.fn>[] =>
  [create, update, del, wait, readState].flatMap((m) =>
    Object.values(m as Module).filter((v): v is ReturnType<typeof vi.fn> => vi.isMockFunction(v))
  );

describe('EMRInstanceFleetConfigProvider delegators hand every argument to the moved body', () => {
  beforeEach(() => {
    for (const spy of allSpies()) spy.mockReset();
  });

  it('covers every delegator the class has', () => {
    const own = Object.getOwnPropertyNames(EMRInstanceFleetConfigProvider.prototype).filter(
      (name) =>
        name !== 'constructor' &&
        /\breturn [\w$.]+\.call\(\s*this\b/.test(
          String((EMRInstanceFleetConfigProvider.prototype as unknown as Module)[name])
        )
    );
    expect(Object.getOwnPropertyNames(EMRInstanceFleetConfigProvider.prototype).length).toBe(
      own.length + 9
    );
    expect(own.sort()).toEqual(DELEGATORS.map(([name]) => name).sort());
  });

  it('every moved function the companions export is reached by a delegator', () => {
    for (const mod of [create, update, del, wait, readState] as Module[]) {
      const named = DELEGATORS.filter(([, m]) => m === mod).map(([, , fn]) => fn);
      const exported = Object.keys(mod).filter((k) => vi.isMockFunction(mod[k]));
      expect(exported.sort()).toEqual(named.sort());
    }
  });

  for (const [method, mod, fn, arity] of DELEGATORS) {
    it(`${method} forwards ${arity} argument(s) in order to ${fn} and returns its result`, () => {
      const provider = new EMRInstanceFleetConfigProvider();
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
