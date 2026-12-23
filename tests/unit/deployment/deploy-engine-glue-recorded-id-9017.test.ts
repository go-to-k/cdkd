import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#9017: the engine judges a Glue table's name against the recorded id and the name it
// generates. Each site that calls the rule must hand it both.

const log = vi.hoisted(() => {
  const fns: Record<string, unknown> = {};
  for (const level of ['setLevel', 'debug', 'info', 'warn', 'error']) fns[level] = vi.fn();
  fns['child'] = () => fns;
  return fns;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => log }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFormation: { send: vi.fn() } }),
}));
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn(async (value: unknown, context?: { recordedSecretValues?: Map<string, string> }) => {
      if (lateSecret !== undefined) {
        context?.recordedSecretValues?.set(lateSecret, '{{resolve:secretsmanager:new:SecretString:c}}');
      }
      return late(value);
    }),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import { notUpdatableRemedy } from '../../../src/deployment/deploy-engine/update-in-place/update-failure-remedy.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import { ccAlreadyExistsError } from '../_aws-sdk-error.js';
import type { ResourceChange } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const TYPE = 'AWS::Glue::Table';
let lateName: string | undefined;
/** A secret the new template resolves. */
let lateSecret: string | undefined;
/** `{ Ref: 'Late' }` resolves only during the deploy. */
function late(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(late);
  if (value === null || typeof value !== 'object') return value;
  if ((value as Bag)['Ref'] === 'Late') return lateName;
  return Object.fromEntries(
    Object.entries(value).flatMap(([k, v]) => {
      const out = late(v);
      return out === undefined ? [] : [[k, out]];
    })
  );
}
const inStack = <T>(fn: () => T): T =>
  withStackScope({ stackName: 'S', stackInstanceId: undefined, nameGenerations: undefined }, fn);

const provider = { create: vi.fn(), update: vi.fn(), delete: vi.fn(), getAttribute: vi.fn() };

async function deploy(
  recorded: Bag,
  id: string,
  ceiling: boolean | 'certain',
  type = TYPE,
  desired: Bag = { DatabaseName: 'db', TableInput: { Name: { Ref: 'Late' }, Description: 'new' } },
  replace = false,
  move?: { from: 'sdk' | 'cc-api'; to: 'sdk' | 'cc-api' }
): Promise<Record<string, Bag>> {
  const block = Object.keys(desired).find((key) => key.endsWith('Input'))!;
  const engine = new DeployEngine(
    { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('e') } as never,
    { acquireLockWithRetry: vi.fn(), releaseLock: vi.fn() } as never,
    { buildGraph: vi.fn(), getExecutionLevels: vi.fn(), getDirectDependencies: () => [] } as never,
    new DiffCalculator() as never,
    {
      hasProvider: () => true,
      getProvider: () => provider,
      getProviderFor: (input: { forceCcApi?: boolean; provisionedBy?: 'sdk' | 'cc-api' }) => ({
        provider,
        provisionedBy: input.forceCcApi ? 'cc-api' : move === undefined ? 'sdk' : (input.provisionedBy ?? 'sdk'),
      }),
      ccRouteUnavailableReason: () => undefined,
      getRegisteredTypes: () => [],
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    {
      forceStatefulRecreation: true,
      replace,
      ...(move && {
        recreateTargets: {
          stackName: 'S',
          viaCcApi: new Set(move.to === 'cc-api' ? ['R'] : []),
          viaSdkProvider: new Set(move.to === 'sdk' ? ['R'] : []),
        },
      }),
    },
    'us-east-1'
  );
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    currentProperties: recorded,
    desiredProperties: desired,
    propertyChanges: [
      {
        path: block,
        oldValue: recorded[block],
        newValue: desired[block],
        requiresReplacement: ceiling !== false,
        // A ceiling is a replacement the deploy confirms once the value resolves.
        ...(ceiling === true && { provisionalReplacement: true }),
      } as never,
    ],
  };
  const state = {
    R: { physicalId: id, resourceType: type, properties: recorded, attributes: {}, dependencies: [], provisionedBy: move?.from ?? ('sdk' as const) },
  };
  await inStack(() =>
    provisionResource(engine, 'R', change, state as never, 'S', {
      Resources: { R: { Type: type, Properties: desired } },
    })
  );
  return state as never;
}

beforeEach(() => {
  lateSecret = undefined;
  vi.clearAllMocks();
  provider.create.mockResolvedValue({ physicalId: 'db|new', attributes: {} });
  provider.update.mockImplementation(async (_l: string, id: string) => ({ physicalId: id, wasReplaced: false, attributes: {} }));
});

const nameless = { DatabaseName: 'db', TableInput: { Description: 'old' } };
const generated = { DatabaseName: 'db', TableInput: { Name: 's-r', Description: 'old' } };

describe.each([false, true])('a table name that resolves during the deploy (planned ceiling: %s)', (ceiling) => {
  it.each<[string, Bag, string, string | undefined, boolean]>([
    ['the name the table already has', nameless, 'db|orders', 'orders', false],
    ['another name', nameless, 'db|orders', 'sales', true],
    ['no name, where cdkd generates the current one', generated, 'db|s-r', undefined, false],
    ['no name, where cdkd generates another one', { ...generated, TableInput: { Name: 'orders' } }, 'db|orders', undefined, true],
  ])('%s', async (_label, recorded, id, resolved, replaced) => {
    lateName = resolved;
    await deploy(recorded, id, ceiling);
    expect(provider.create).toHaveBeenCalledTimes(replaced ? 1 : 0);
    expect(provider.update).toHaveBeenCalledTimes(replaced ? 0 : 1);
  });
});

describe('a collision that names the old physical id', () => {
  it.each([
    ['test-value', undefined],
    ['demo"value', undefined],
    ['demo\\value', undefined],
    ['test-é-value', undefined],
    // The new template's secret is part of the old one.
    ['newsecret-test-value', 'newsecret'],
    ['newsecret"demo', 'newsecret'],
  ])(
    'masks one derived from a secret nested name: %s (a new secret: %s)',
    async (id, secret) => {
      lateSecret = secret;
      provider.create.mockRejectedValue(ccAlreadyExistsError("CREATE failed for R: Resource of type 'AWS::Glue::Connection' with identifier 'next' already exists."));
      const recorded = { ConnectionInput: { Name: '{{resolve:secretsmanager:n:SecretString:c}}' } };
      lateName = 'next';
      const failure: unknown = await deploy(recorded, id, 'certain', 'AWS::Glue::Connection', {
        ConnectionInput: { Name: { Ref: 'Late' }, Description: 'new' },
      }).then(
        () => undefined,
        (error: unknown) => error
      );
      const shown = [
        String((failure as Error | undefined)?.message),
        ...Object.values(log).flatMap((fn) =>
          vi.isMockFunction(fn) ? fn.mock.calls.map((call) => String(call[0])) : []
        ),
      ].join('\n');
      expect(shown).toContain('collided');
      expect(shown).toContain('***');
      for (const spelling of [id, JSON.stringify(id).slice(1, -1), 'demo', 'test-']) {
        expect(shown).not.toContain(spelling);
      }
      expect(provider.delete).not.toHaveBeenCalled();
    }
  );
});

describe('a create that returns the old resource', () => {
  it('masks the old id whole, where a new secret is part of it', async () => {
    const id = 'newsecret-test-value';
    lateSecret = 'newsecret';
    provider.create.mockResolvedValue({ physicalId: id, attributes: {} });
    const failure = await deploy(
      { ConnectionInput: { Name: '{{resolve:secretsmanager:n:SecretString:c}}' } },
      id,
      'certain',
      'AWS::Glue::Connection',
      { ConnectionInput: { Description: 'new' } },
      false,
      { from: 'sdk', to: 'sdk' }
    ).then(
      () => undefined,
      (error: unknown) => error as Error
    );
    const shown = [String(failure?.message), String((failure?.cause as Error | undefined)?.message)].join('\n');
    expect(shown).toContain('instead of a new one');
    expect(shown).not.toContain('test-value');
    expect(provider.delete).not.toHaveBeenCalled();
  });
});

describe('--replace after a refused create', () => {
  const CONN = 'AWS::Glue::Connection';
  const desired = { CatalogId: '1', ConnectionInput: { Name: { Ref: 'Late' }, Description: 'new' } };
  const collide = async (id: string, name?: string): Promise<void> => {
    lateName = 'orders';
    provider.create.mockRejectedValueOnce(
      ccAlreadyExistsError(
        `CREATE failed for R: Resource of type '${CONN}' with identifier 'orders' already exists.`
      )
    );
    const recorded = {
      CatalogId: '1',
      ConnectionInput: { ...(name && { Name: name }), Description: 'old' },
    };
    await deploy(recorded, id, 'certain', CONN, desired, true);
  };

  it.each([
    ['named', '1|orders', '1|orders'],
    ['un-named', '1|orders', undefined],
    ['un-named', 'archive|orders', undefined],
  ])('keeps an old %s connection %s that only ends in the taken name', async (_label, id, name) => {
    await expect(collide(id, name)).rejects.toThrow();
    expect(provider.create).toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
  });

  it('deletes the old connection that holds the name itself (control)', async () => {
    await collide('orders');
    expect(provider.delete).toHaveBeenCalledTimes(1);
  });
});

describe('--recreate-via-* on a Glue connection', () => {
  const calls = (): string[] => [
    ...provider.create.mock.invocationCallOrder.map((at) => [at, 'create'] as const),
    ...provider.delete.mock.invocationCallOrder.map((at) => [at, 'delete'] as const),
  ]
    .sort(([a], [b]) => a - b)
    .map(([, what]) => what);
  const move = (from: 'sdk' | 'cc-api', recorded: Bag, id: string, input: Bag) =>
    deploy(
      { CatalogId: '1', ConnectionInput: recorded },
      id,
      'certain',
      'AWS::Glue::Connection',
      { CatalogId: '1', ConnectionInput: { ...input, Description: 'new' } },
      false,
      { from, to: from === 'sdk' ? 'cc-api' : 'sdk' }
    );

  it('two connections that share an id across the routes are both handled', async () => {
    // `1|orders` through the SDK, then `orders` in catalog 1 through Cloud Control.
    provider.create.mockResolvedValue({ physicalId: '1|orders', attributes: {} });
    const state = await move('sdk', { Name: '1|orders' }, '1|orders', { Name: 'orders' });
    expect(calls()).toEqual(['create', 'delete']);
    expect(state['R']).toMatchObject({ physicalId: '1|orders', provisionedBy: 'cc-api' });
  });

  it('reads the catalog in a Cloud Control id: the same generated name is deleted first', async () => {
    provider.create.mockResolvedValue({ physicalId: 'R', attributes: {} });
    await move('cc-api', {}, '1|R', {});
    expect(calls()).toEqual(['delete', 'create']);
  });

  it('the same for a declared name the id holds and the record does not', async () => {
    provider.create.mockResolvedValue({ physicalId: 'orders', attributes: {} });
    await move('cc-api', { Name: 'legacy' }, '1|orders', { Name: 'orders' });
    expect(calls()).toEqual(['delete', 'create']);
  });
});

describe('the remedy of a refused in-place update', () => {
  const remedy = (recorded: Bag, id: string, tableInput: Bag): string =>
    inStack(() =>
      notUpdatableRemedy({
        logicalId: 'R',
        resourceType: TYPE,
        stackName: 'S',
        changedProperties: new Set(['TableInput']),
        record: { physicalId: id, resourceType: TYPE, properties: recorded } as never,
        desiredProperties: { DatabaseName: 'db', TableInput: tableInput },
        updateReplacePolicy: undefined,
        nestedChild: false,
      })
    );
  const inPlace = 'applies in place rather than replacing the resource';

  it('reads the recorded id and the generated name', () => {
    expect(remedy(nameless, 'db|orders', { Name: 'orders' })).toContain(inPlace);
    expect(remedy(nameless, 'db|orders', { Name: 'sales' })).not.toContain(inPlace);
    expect(remedy(generated, 'db|s-r', {})).toContain(inPlace);
    expect(remedy(generated, 'db|s-r', { Name: 'sales' })).not.toContain(inPlace);
  });
});
