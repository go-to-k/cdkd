import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ bedrockAgentCoreControl: { send: vi.fn() } }),
}));

async function spyAll(load: () => Promise<Record<string, unknown>>) {
  const actual = await load();
  return Object.fromEntries(
    Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? vi.fn() : v])
  );
}

vi.mock('../../../src/provisioning/providers/agentcore-runtime/read-state.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/agentcore-runtime/create-preflight.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);

import { AgentCoreRuntimeProvider } from '../../../src/provisioning/providers/agentcore-runtime-provider.js';
import * as readState from '../../../src/provisioning/providers/agentcore-runtime/read-state.js';
import * as createPreflight from '../../../src/provisioning/providers/agentcore-runtime/create-preflight.js';

type Module = Record<string, unknown>;

/**
 * Last column is the moved function's arity minus `this`, not the delegator's, so a dropped last
 * parameter fails.
 */
const DELEGATORS: ReadonlyArray<readonly [string, Module, string, number]> = [
  ['readCurrentState', readState, 'readCurrentState', 3],
  ['import', readState, 'importImpl', 1],
  ['refuseCreate', createPreflight, 'createPreflight', 4],
];

const allSpies = (): ReturnType<typeof vi.fn>[] =>
  [readState, createPreflight].flatMap((m) =>
    Object.values(m as Module).filter((v): v is ReturnType<typeof vi.fn> => vi.isMockFunction(v))
  );

describe('AgentCoreRuntimeProvider delegators hand every argument to the moved body', () => {
  beforeEach(() => {
    for (const spy of allSpies()) spy.mockReset();
  });

  it('covers every delegator the class has', () => {
    const own = Object.getOwnPropertyNames(AgentCoreRuntimeProvider.prototype).filter(
      (name) =>
        name !== 'constructor' &&
        /\breturn [\w$.]+\.call\(\s*this\b/.test(
          String((AgentCoreRuntimeProvider.prototype as unknown as Module)[name])
        )
    );
    expect(Object.getOwnPropertyNames(AgentCoreRuntimeProvider.prototype).length).toBe(
      // 13 = the constructor and the non-delegator methods that stay in the class.
      own.length + 13
    );
    expect(own.sort()).toEqual(DELEGATORS.map(([name]) => name).sort());
  });

  it('every moved function the companions export is reached by a delegator', () => {
    for (const mod of [readState, createPreflight] as Module[]) {
      const named = DELEGATORS.filter(([, m]) => m === mod).map(([, , fn]) => fn);
      const exported = Object.keys(mod).filter((k) => vi.isMockFunction(mod[k]));
      expect(exported.sort()).toEqual(named.sort());
    }
  });

  for (const [method, mod, fn, arity] of DELEGATORS) {
    it(`${method} forwards ${arity} argument(s) in order to ${fn} and returns its result`, () => {
      const provider = new AgentCoreRuntimeProvider();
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
