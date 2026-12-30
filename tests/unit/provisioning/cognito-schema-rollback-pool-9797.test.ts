/**
 * go-to-k/cdkd#9797: a user pool's Schema change is planned on the attributes the pool has.
 *
 * Generated: every record x failed attempt x subset of the attempt AWS took x next template, with
 * and without the failed update being reverted. The fake pool refuses a second add of a name, as
 * AWS does.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { SchemaAttributeType } from '@aws-sdk/client-cognito-identity-provider';

const send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-cognito-identity-provider', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-cognito-identity-provider')>()),
  CognitoIdentityProviderClient: vi.fn(() => ({
    send,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));

import { CognitoUserPoolProvider } from '../../../src/provisioning/providers/cognito-provider.js';
import {
  replayFailedOperations,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::Cognito::UserPool';
const POOL = 'us-east-1_abc123';
const DECLARED: Record<string, SchemaAttributeType> = {
  plan: { Name: 'plan', AttributeDataType: 'String', Mutable: true },
  level: {
    Name: 'level',
    AttributeDataType: 'Number',
    Mutable: true,
    NumberAttributeConstraints: { MinValue: '1', MaxValue: '9' },
  },
  dev: { Name: 'dev', AttributeDataType: 'String', DeveloperOnlyAttribute: true },
};
const NAMES = Object.keys(DECLARED);

let pool: Map<string, SchemaAttributeType>;

const live = (attr: SchemaAttributeType): SchemaAttributeType => ({
  Mutable: true,
  DeveloperOnlyAttribute: false,
  Required: false,
  ...attr,
  Name: `${attr.DeveloperOnlyAttribute === true ? 'dev:' : ''}custom:${attr.Name}`,
});
const setPool = (names: readonly string[]): void => {
  pool = new Map(names.map((name) => [name, live(DECLARED[name]!)]));
};
const bag = (names: readonly string[], minimum = 8): Record<string, unknown> => ({
  Policies: { PasswordPolicy: { MinimumLength: minimum } },
  Schema: names.map((name) => DECLARED[name]!),
});
const namesOf = (properties: Record<string, unknown> | undefined): string[] =>
  ((properties?.['Schema'] ?? []) as SchemaAttributeType[]).map((attr) => attr.Name!).sort();
const subsets = (names: readonly string[]): string[][] =>
  names.reduce<string[][]>((all, name) => [...all, ...all.map((set) => [...set, name])], [[]]);

beforeEach(() => {
  send.mockReset();
  send.mockImplementation(
    async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      if (command.constructor.name === 'DescribeUserPoolCommand') {
        return {
          UserPool: {
            Id: POOL,
            Arn: `arn:aws:cognito-idp:us-east-1:123456789012:userpool/${POOL}`,
            SchemaAttributes: [
              { Name: 'email', AttributeDataType: 'String', Mutable: true },
              ...pool.values(),
            ],
          },
        };
      }
      if (command.constructor.name === 'AddCustomAttributesCommand') {
        for (const attr of command.input['CustomAttributes'] as SchemaAttributeType[]) {
          if (pool.has(attr.Name!)) {
            throw Object.assign(new Error(`Existing attribute already has name ${attr.Name}`), {
              name: 'InvalidParameterException',
            });
          }
          pool.set(attr.Name!, live(attr));
        }
      }
      return {};
    }
  );
});

const record = (properties: Record<string, unknown>): ResourceState =>
  ({
    physicalId: POOL,
    resourceType: TYPE,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  }) as unknown as ResourceState;

/** `cdkd rollback --revert-failed`: the record it leaves behind. */
async function revertFailed(recorded: string[], attempted: string[]): Promise<ResourceState> {
  const provider = new CognitoUserPoolProvider();
  const previousState = record(bag(recorded));
  const state = { Pool: structuredClone(previousState) };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const ctx = {
    logger,
    region: 'us-east-1',
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
  } as unknown as RollbackExecutorContext;
  const outcome = await replayFailedOperations(
    [
      {
        logicalId: 'Pool',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: POOL,
        provisionedBy: 'sdk',
        previousState,
        attemptedProperties: bag(attempted, 12),
      } as unknown as FailedOperation,
    ],
    state,
    'S',
    ctx
  );
  expect(outcome.failures).toBe(0);
  return state.Pool;
}

async function deploy(names: string[], from: ResourceState): Promise<Record<string, unknown>> {
  const desired = bag(names, 10);
  const result = await new CognitoUserPoolProvider().update(
    'Pool',
    POOL,
    TYPE,
    desired,
    from.properties
  );
  return result.effectiveProperties ?? desired;
}

const CASES = subsets(NAMES).flatMap((recorded) =>
  subsets(NAMES)
    .filter((attempted) => recorded.every((name) => attempted.includes(name)))
    .flatMap((attempted) =>
      subsets(attempted)
        .filter((held) => recorded.every((name) => held.includes(name)))
        .map((held) => ({ recorded, attempted, held }))
    )
);

describe('a user pool whose update failed', () => {
  it('covers a failed update AWS took nothing, part and all of', () => {
    expect(CASES).toHaveLength(64);
  });

  it.each(CASES)(
    'reverted, is recorded with what it has ($recorded -> $attempted, AWS took $held)',
    async ({ recorded, attempted, held }) => {
      setPool(held);
      const after = await revertFailed(recorded, attempted);
      expect(namesOf(after.properties)).toEqual([...held].sort());
      expect([...pool.keys()].sort()).toEqual([...held].sort());

      for (const next of subsets(NAMES).filter((set) => held.every((name) => set.includes(name)))) {
        setPool(held);
        expect(namesOf(await deploy(next, after))).toEqual([...next].sort());
        expect([...pool.keys()].sort()).toEqual([...next].sort());
      }
    }
  );

  it.each(CASES)(
    'not reverted, takes the attempt again ($recorded -> $attempted, AWS took $held)',
    async ({ recorded, attempted, held }) => {
      setPool(held);
      expect(namesOf(await deploy(attempted, record(bag(recorded))))).toEqual([...attempted].sort());
      expect([...pool.keys()].sort()).toEqual([...attempted].sort());
    }
  );
});

describe('a Schema change on a pool', () => {
  it('leaves out an attribute the record names and the pool lacks', async () => {
    setPool(['plan']);
    const recorded = await deploy(['plan'], record(bag(['plan', 'level'])));
    expect(namesOf(recorded)).toEqual(['plan']);
  });

  it('refuses to drop an attribute the pool has', async () => {
    setPool(['plan', 'level']);
    await expect(deploy(['plan'], record(bag(['plan', 'level'])))).rejects.toThrow(
      /removed attribute 'level'/
    );
  });

  const team = (extra: SchemaAttributeType): SchemaAttributeType => ({
    Name: 'team',
    AttributeDataType: 'String',
    ...extra,
  });
  const LOOSER: Array<[string, SchemaAttributeType, SchemaAttributeType]> = [
    ['a constraint', team({ StringAttributeConstraints: { MaxLength: '10' } }), team({})],
    ['Mutable', team({ Mutable: false }), team({})],
    [
      'a changed constraint',
      team({ StringAttributeConstraints: { MaxLength: '10' } }),
      team({ StringAttributeConstraints: { MaxLength: '20' } }),
    ],
  ];
  it.each(LOOSER)('refuses a template that drops or changes %s', async (_what, held, wanted) => {
    pool = new Map([['team', live(held)]]);
    await expect(
      new CognitoUserPoolProvider().update('Pool', POOL, TYPE, { Schema: [wanted] }, { Schema: [held] })
    ).rejects.toThrow(/modified attribute 'team'/);
  });
  it.each(LOOSER)('restores the record when the attempt dropped or changed %s', async (_what, held, wanted) => {
    pool = new Map([['team', live(held)]]);
    const result = await new CognitoUserPoolProvider().update(
      'Pool',
      POOL,
      TYPE,
      { Schema: [held] },
      { Schema: [wanted] },
      { replayingState: true, previousIsAttempted: true }
    );
    expect((result.effectiveProperties ?? { Schema: [held] })['Schema']).toEqual([held]);
  });

  it.each(['custom:plan', '***', '{{resolve:ssm-secure:name}}'])(
    'keeps refusing to drop a recorded name it cannot match (%s)',
    async (name) => {
      setPool(['plan']);
      await expect(
        new CognitoUserPoolProvider().update(
          'Pool',
          POOL,
          TYPE,
          { Schema: [] },
          { Schema: [{ ...DECLARED['plan'], Name: name }] }
        )
      ).rejects.toMatchObject({ name: 'ResourceUpdateNotSupportedError' });
    }
  );

  it('takes an empty attribute list as no answer', async () => {
    send.mockImplementation(async () => ({ UserPool: { SchemaAttributes: [] } }));
    await expect(deploy([], record(bag(['plan'])))).rejects.toThrow(/removed attribute 'plan'/);
  });

  it('lets AWS refuse an attribute the pool has with another type', async () => {
    setPool([]);
    pool.set('level', live({ Name: 'level', AttributeDataType: 'String' }));
    await expect(deploy(['level'], record(bag([])))).rejects.toThrow(/Existing attribute/);
  });

  it('does not take an immutable attribute for the default one a template now declares', async () => {
    pool = new Map([['team', live(team({ Mutable: false }))]]);
    await expect(
      new CognitoUserPoolProvider().update('Pool', POOL, TYPE, { Schema: [team({})] }, { Schema: [] })
    ).rejects.toThrow(/Existing attribute/);
  });

  it.each([
    { Name: 'level', AttributeDataType: 'String' },
    { ...DECLARED['level'], NumberAttributeConstraints: { MinValue: '1', MaxValue: '5' } },
  ] as SchemaAttributeType[])(
    'does not record an attempted attribute the pool has as %o',
    async (other) => {
      setPool(['plan']);
      pool.set('level', live(other));
      const reverted = await revertFailed(['plan'], ['plan', 'level']);
      expect(namesOf(reverted.properties)).toEqual(['plan']);
    }
  );

  it('tells a developer-only attribute from a custom one of the same name', async () => {
    pool = new Map([['dev:dev', live(DECLARED['dev']!)]]);
    const custom = { Name: 'dev', AttributeDataType: 'String' } as const;
    await new CognitoUserPoolProvider().update('Pool', POOL, TYPE, { Schema: [custom] }, { Schema: [] });
    expect(send.mock.calls.map(([command]) => command.constructor.name)).toContain(
      'AddCustomAttributesCommand'
    );
  });

  it('reads a boolean a template spells as a string in any case', async () => {
    const dev = { Name: 'dev', AttributeDataType: 'String', Mutable: 'True', DeveloperOnlyAttribute: 'True' };
    pool = new Map([['dev:dev', live(DECLARED['dev']!)]]);
    await new CognitoUserPoolProvider().update('Pool', POOL, TYPE, { Schema: [dev] }, { Schema: [] });
    expect(send.mock.calls.map(([command]) => command.constructor.name)).not.toContain(
      'AddCustomAttributesCommand'
    );
  });

  it('trusts the record of a completed update over a lagging read', async () => {
    setPool(['plan']);
    const result = await new CognitoUserPoolProvider().update(
      'Pool',
      POOL,
      TYPE,
      bag(['plan']),
      bag(['plan', 'level']),
      { replayingState: true }
    );
    expect(namesOf(result.effectiveProperties)).toEqual(['level', 'plan']);
  });

  it('whose pool cannot be read, reverts to a record the next deploy completes', async () => {
    setPool(['plan']);
    send.mockImplementationOnce(async () => {
      throw Object.assign(new Error('denied'), { name: 'NotAuthorizedException' });
    });
    const planned = await revertFailed(['plan'], ['plan', 'level']);
    expect(namesOf(planned.properties)).toEqual(['plan']);
    await deploy(['plan', 'level'], planned);
    expect([...pool.keys()].sort()).toEqual(['level', 'plan']);
  });

  it('reads nothing more when the Schema did not change', async () => {
    setPool(['plan']);
    await deploy(['plan'], record(bag(['plan'])));
    const reads = send.mock.calls.filter(
      ([command]) => command.constructor.name === 'DescribeUserPoolCommand'
    );
    expect(reads).toHaveLength(1);
  });
});
