/**
 * Arity is the moved function's own (minus `this`), so a delegator that drops its last parameter
 * fails.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const secretsManager = { send: vi.fn() };
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ secretsManager }),
}));

async function spyAll(load: () => Promise<Record<string, unknown>>) {
  const actual = await load();
  return Object.fromEntries(
    Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? vi.fn() : v])
  );
}

vi.mock('../../../src/provisioning/providers/secretsmanager-secret/create.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/secretsmanager-secret/update.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/secretsmanager-secret/delete.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/secretsmanager-secret/secret-value.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/secretsmanager-secret/read-state.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);

import { SecretsManagerSecretProvider } from '../../../src/provisioning/providers/secretsmanager-secret-provider.js';
import * as create from '../../../src/provisioning/providers/secretsmanager-secret/create.js';
import * as update from '../../../src/provisioning/providers/secretsmanager-secret/update.js';
import * as del from '../../../src/provisioning/providers/secretsmanager-secret/delete.js';
import * as secretValue from '../../../src/provisioning/providers/secretsmanager-secret/secret-value.js';
import * as readState from '../../../src/provisioning/providers/secretsmanager-secret/read-state.js';

type Module = Record<string, unknown>;

const DELEGATORS: ReadonlyArray<readonly [string, Module, string, number]> = [
  ['create', create, 'create', 4],
  ['refuseCreate', create, 'createPreflight', 4],
  ['update', update, 'update', 6],
  ['replicaRegionsBlockingDelete', del, 'replicaRegionsBlockingDelete', 2],
  ['delete', del, 'deleteImpl', 5],
  ['retainPreviousGenerateBlock', secretValue, 'retainPreviousGenerateBlock', 3],
  ['changedSecretValue', secretValue, 'changedSecretValue', 4],
  ['asPersisted', secretValue, 'asPersisted', 1],
  ['generateSecretString', secretValue, 'generateSecretString', 2],
  ['readCurrentState', readState, 'readCurrentState', 5],
  ['settleSecretTags', readState, 'settleSecretTags', 5],
  ['import', readState, 'importImpl', 1],
];

const MODULES: Module[] = [create, update, del, secretValue, readState];

const allSpies = (): ReturnType<typeof vi.fn>[] =>
  MODULES.flatMap((m) =>
    Object.values(m).filter((v): v is ReturnType<typeof vi.fn> => vi.isMockFunction(v))
  );

describe('SecretsManagerSecretProvider delegators hand every argument to the moved body', () => {
  beforeEach(() => {
    for (const spy of allSpies()) spy.mockReset();
  });

  it('covers every delegator the class has', () => {
    const own = Object.getOwnPropertyNames(SecretsManagerSecretProvider.prototype).filter(
      (name) =>
        name !== 'constructor' &&
        /\breturn \(?[\w$.]+(?:<\w+>)?\)?\.call\(\s*this\b/.test(
          String((SecretsManagerSecretProvider.prototype as unknown as Module)[name])
        )
    );
    expect(Object.getOwnPropertyNames(SecretsManagerSecretProvider.prototype).length).toBe(
      // +6 covers the constructor and the class's own non-delegator methods.
      own.length + 6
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

  it('the moved bodies talk to the Secrets Manager client the constructor wired', () => {
    expect(new SecretsManagerSecretProvider().smClient).toBe(secretsManager);
  });

  for (const [method, mod, fn, arity] of DELEGATORS) {
    it(`${method} forwards ${arity} argument(s) in order to ${fn} and returns its result`, () => {
      const provider = new SecretsManagerSecretProvider();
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
