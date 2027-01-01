import { describe, it, expect, vi } from 'vite-plus/test';
import { handlerChanges } from '../../../src/deployment/rollback-executor/failed-after-completed.js';
import { replaySteps } from '../../../src/deployment/rollback-executor/plan.js';
import {
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const TARGET = 'AWS::BedrockAgentCore::GatewayTarget';
const row = (
  resourceType: string,
  physicalId: string,
  dependencies: string[] = [],
  properties: Record<string, unknown> = {}
): ResourceState => ({
  physicalId,
  resourceType,
  properties,
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});
const update = (
  id: string,
  previousState: ResourceState,
  extra: Partial<CompletedOperation> = {}
): CompletedOperation => ({
  logicalId: id,
  changeType: 'UPDATE',
  resourceType: previousState.resourceType,
  provisionedBy: 'sdk',
  physicalId: previousState.physicalId,
  previousState,
  properties: { v: 'new' },
  oldResourceRetained: false,
  ...extra,
});

const POLICIES: Array<[string, ResourceState]> = [
  ['a policy', row('AWS::IAM::Policy', 'pol', ['Role'], { PolicyName: 'pol', Roles: ['gw-role'] })],
  ['a policy recorded by an older cdkd', row('AWS::IAM::Policy', 'pol:gw-role', ['Role'], {})],
  ['a role spelled in another case', row('AWS::IAM::Policy', 'pol', [], { Roles: ['GW-Role'] })],
  [
    'a managed policy',
    row('AWS::IAM::ManagedPolicy', 'arn:aws:iam::123456789012:policy/pol', ['Role'], {
      Roles: ['other', 'gw-role'],
    }),
  ],
];

/** How a reader's old record leads to the role. */
const ROUTES: Array<[string, Record<string, ResourceState>, string[]]> = [
  ['directly', {}, ['Role']],
  ['through the gateway', { Gateway: row('AWS::BedrockAgentCore::Gateway', 'gw', ['Role']) }, ['Gateway']],
  [
    'through two resources',
    {
      Gateway: row('AWS::BedrockAgentCore::Gateway', 'gw', ['Fn']),
      Fn: row('AWS::Lambda::Function', 'fn', ['Role']),
    },
    ['Gateway'],
  ],
];
const ROLE = row('AWS::IAM::Role', 'gw-role');

const order = (ops: CompletedOperation[], records: Record<string, ResourceState>): string[] =>
  replaySteps(ops, records).map((step) => step.op.logicalId);

describe('a reader reverts after the policy of a role it reaches (go-to-k/cdkd#9947)', () => {
  const cases = POLICIES.flatMap(([policy, old]) =>
    ROUTES.map(([route, between, deps]) => ({ policy, route, old, between, deps }))
  );

  it.each(cases)('$policy, reached $route', ({ old, between, deps }) => {
    const target = row(TARGET, 'tool', deps);
    const records = { Role: ROLE, Policy: old, Target: target, ...between };
    // Both completion orders: the replay starts from the reverse of each.
    const ops = [update('Policy', old), update('Target', target)];
    expect(order(ops, records)).toEqual(['Policy', 'Target']);
    expect(order([...ops].reverse(), records)).toEqual(['Policy', 'Target']);
  });

  it.each(cases)('$policy, reached $route by an update that failed', ({ old, between, deps }) => {
    const failed = {
      changeType: 'UPDATE',
      logicalId: 'Target',
      resourceType: TARGET,
    } as FailedOperation;
    const records = { Role: ROLE, Policy: old, Target: row(TARGET, 'tool', deps), ...between };
    const waits = (op: CompletedOperation): string[] => [
      ...(handlerChanges([failed], records, [op]).get(failed) ?? []),
    ];
    expect(waits(update('Policy', old))).toEqual(['Policy']);
    // The reversal of a replacement skips a copy the attempt reads, and the attempt's own revert
    // waits for that reversal: waiting would leave both.
    const replacedFn = update('Fn2', row('AWS::Lambda::Function', 'fn-old'), { physicalId: 'fn-new' });
    const reading = (extra: Partial<FailedOperation>): string[] => {
      const op = { ...failed, ...extra } as FailedOperation;
      return [...(handlerChanges([op], records, [update('Policy', old), replacedFn]).get(op) ?? [])];
    };
    expect(reading({ reads: [] })).toEqual(['Policy']);
    expect(reading({ reads: ['Fn2'] })).toEqual([]);
    expect(reading({ reads: [], attemptedProperties: { Arn: 'x:fn-new' } })).toEqual([]);
    expect(reading({})).toEqual([]);
    // Through what the deploy created, which goes before the copy it reads; not through an update.
    const through = (changeType: 'CREATE' | 'UPDATE', type: string): string[] => {
      const op = { ...failed, reads: ['Between'] } as FailedOperation;
      const between = { ...update('Between', row(type, 'between')), changeType };
      const state = { ...records, Between: row(type, 'between', ['Plain']), Plain: row('AWS::SNS::Topic', 't', ['Fn2']) };
      return [
        ...(handlerChanges([op], state, [update('Policy', old), replacedFn, between]).get(op) ?? []),
      ];
    };
    expect(through('CREATE', 'AWS::EC2::SecurityGroup')).toEqual([]);
    expect(through('UPDATE', 'AWS::EC2::SecurityGroup')).toEqual(['Policy']);
    expect(through('UPDATE', 'Custom::Thing')).toEqual([]);
    for (const reads of [null, {}, [null]]) {
      expect(reading({ reads } as unknown as Partial<FailedOperation>)).toEqual([]);
    }
    // A value the attempt did not change names no new copy.
    const unchanged = { Description: 'the fn-new one' };
    expect(
      reading({
        reads: [],
        attemptedProperties: unchanged,
        previousState: row(TARGET, 'tool', deps, unchanged),
      })
    ).toEqual(['Policy']);
    // A created policy is deleted, which restores nothing.
    expect(waits({ ...update('Policy', old), changeType: 'CREATE' })).toEqual([]);
  });

  it('a standalone role policy is waited for by a failed update, and keeps its wall otherwise', () => {
    const old = row('AWS::IAM::RolePolicy', 'pol|gw-role', ['Role'], { RoleName: 'gw-role' });
    const target = row(TARGET, 'tool', ['Role']);
    const records = { Role: ROLE, Policy: old, Target: target };
    const failed = { changeType: 'UPDATE', logicalId: 'Target', resourceType: TARGET } as FailedOperation;
    expect([...handlerChanges([failed], records, [update('Policy', old)]).get(failed)!]).toEqual(['Policy']);
    expect(order([update('Policy', old), update('Target', target)], records)).toEqual(['Target', 'Policy']);
  });

  const [, policy] = POLICIES[0]!;
  const base = { Role: ROLE, Policy: policy };

  it('a role the deploy replaced counts under its old name', () => {
    const target = row(TARGET, 'tool', ['Role']);
    const ops = [
      update('Role', ROLE, { physicalId: 'gw-role-2' }),
      update('Policy', policy),
      update('Target', target),
    ];
    const records = {
      Role: row('AWS::IAM::Role', 'gw-role-2'),
      Policy: row('AWS::IAM::Policy', 'pol', ['Role'], { Roles: ['gw-role-2'] }),
      Target: target,
    };
    const steps = order(ops, records);
    expect(steps.indexOf('Policy')).toBeLessThan(steps.indexOf('Target'));
  });

  it('a journaled previous record without its type does not stop the plan', () => {
    const { resourceType: _dropped, ...untyped } = row(TARGET, 'tool', ['Role']);
    const ops = [
      update('Policy', policy),
      { ...update('Target', row(TARGET, 'tool', ['Role'])), previousState: untyped as ResourceState },
    ];
    expect(order(ops, { ...base, Target: row(TARGET, 'tool', ['Role']) })).toEqual(['Policy', 'Target']);
  });

  it.each<[string, Record<string, ResourceState>, CompletedOperation[], string[]]>([
    [
      'a policy of another role',
      { ...base, Policy: row('AWS::IAM::Policy', 'pol', [], { Roles: ['other'] }) },
      [
        update('Policy', row('AWS::IAM::Policy', 'pol', [], { Roles: ['other'] })),
        update('Target', row(TARGET, 'tool', ['Role'])),
      ],
      ['Target', 'Policy'],
    ],
    [
      'a role only the new configuration reaches',
      { ...base, Target: row(TARGET, 'tool', ['Role']) },
      [update('Policy', policy), update('Target', row(TARGET, 'tool'))],
      ['Target', 'Policy'],
    ],
    [
      'another policy of the same role',
      { ...base, Second: row('AWS::IAM::Policy', 'second', ['Role'], { Roles: ['gw-role'] }) },
      [
        update('Policy', policy),
        update('Second', row('AWS::IAM::Policy', 'second', ['Role'], { Roles: ['gw-role'] })),
      ],
      ['Second', 'Policy'],
    ],
    [
      // The target still names the topic's new copy: its revert must land before that copy goes.
      'a policy whose restore needs a delete-first copy the reader still names',
      {
        ...base,
        Policy: { ...policy, dependencies: ['Role', 'Topic'] },
        Topic: row('AWS::SNS::Subscription', 'sub-new'),
        Target: row(TARGET, 'tool', ['Role', 'Topic']),
      },
      [
        update('Topic', row('AWS::SNS::Subscription', 'sub-old'), {
          physicalId: 'sub-new',
          oldDeletedBeforeCreate: true,
        }),
        update('Policy', { ...policy, dependencies: ['Role', 'Topic'] }),
        update('Target', row(TARGET, 'tool', ['Role'])),
      ],
      ['Target', 'Topic', 'Policy'],
    ],
    [
      'a policy that itself reads the reader',
      { ...base, Policy: { ...policy, dependencies: ['Role', 'Target'] } },
      [
        update('Target', row(TARGET, 'tool', ['Role'])),
        update('Policy', { ...policy, dependencies: ['Role', 'Target'] }),
      ],
      ['Target', 'Policy'],
    ],
  ])('leaves the order alone for %s', (_name, records, ops, expected) => {
    expect(order(ops, { Target: row(TARGET, 'tool', []), ...records })).toEqual(expected);
  });
});

describe('the warning about a reader left on a moved id names only a reader that holds it', () => {
  const LINK = 'AWS::ApiGatewayV2::VpcLink';
  // An id with no digit is too plain to rewrite inside another record.
  const OLD_ID = 'abcdef';

  async function run(
    reader: string,
    readerOp: boolean,
    kept: boolean
  ): Promise<{ warned: string; link: string | undefined }> {
    const warns: string[] = [];
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: (message: string) => warns.push(message),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    const provider = {
      create: async () => ({ physicalId: 'mnopqr', attributes: {} }),
      update: async (_id: string, physicalId: string) => ({ physicalId, attributes: {} }),
      delete: async () => undefined,
    };
    const API = 'AWS::ApiGatewayV2::Integration';
    const state: Record<string, ResourceState> = {
      Link: row(LINK, 'ghijkl', [], { Name: 'new' }),
      Reader: row(API, 'integ-1', ['Link'], { ConnectionId: reader }),
    };
    await replayRollback(
      [
        update('Link', row(LINK, OLD_ID, [], { Name: 'old' }), {
          physicalId: 'ghijkl',
          oldResourceRetained: kept,
        }),
        ...(readerOp ? [update('Reader', row(API, 'integ-1', ['Link'], { ConnectionId: OLD_ID }))] : []),
      ],
      state,
      's',
      {
        region: 'us-east-1',
        logger,
        providerRegistry: {
          getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
          getProvider: () => provider,
        } as unknown as RollbackExecutorContext['providerRegistry'],
      }
    );
    return {
      warned: warns.filter((w) => w.includes('cannot be matched safely')).join('\n'),
      link: state['Link']?.physicalId,
    };
  }

  it('says nothing once the reader is back on the earlier copy', async () => {
    expect(await run('ghijkl', true, true)).toEqual({ warned: '', link: OLD_ID });
  });

  it('names a reader left on the copy the rollback went back from', async () => {
    const { warned, link } = await run('ghijkl', false, true);
    expect(link).toBe(OLD_ID);
    expect(warned).toContain('Rollback went back to the earlier copy of Link, whose physical id');
    expect(warned).toContain('so Reader may still reference');
  });

  it('names a reader whose own revert puts the old id of a re-created resource back', async () => {
    const { warned, link } = await run('ghijkl', true, false);
    expect(link).toBe('mnopqr');
    expect(warned).toContain('Rollback re-created Link under a new physical id that');
    expect(warned).toContain('so Reader may still reference');
  });
});
