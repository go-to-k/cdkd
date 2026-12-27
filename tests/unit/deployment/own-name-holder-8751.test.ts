/**
 * go-to-k/cdkd#8751: a replacement asking for a name this stack's own state
 * holds. Recurrence of #5143, closed as a class over every container of the
 * state record.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  OWN_RECORD_READERS,
  ownNameHolderAdvice,
  ownNameHolderWarnings,
  ownStateRecordHolding,
  ownStateRecordRemedy,
  refusedBeforeApplyingUnlessReplayed,
  SEARCH_ORDER,
  supersededCopyNamed,
} from '../../../src/deployment/own-name-holder.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { markReplayMayCollide } from '../../../src/deployment/retryable-errors.js';
import { REVERSE_REPLACEMENT_NAME_KEYS } from '../../../src/deployment/replacement-name-holder/name-keys.js';
import { FALLBACK_NAME_RULES } from '../../../src/provisioning/resource-name/fallback-rules.js';
import { generateResourceName, withStackScope } from '../../../src/provisioning/resource-name.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

const QUEUE = 'AWS::SQS::Queue';
const OLD = 'https://sqs.us-east-1.amazonaws.com/123456789012/app-qa';

const copyOf = (
  props: Record<string, unknown>,
  extra: { logicalId?: string; resourceType?: string } = {}
): Pick<StackState, 'supersededResources'> => ({
  supersededResources: [
    {
      logicalId: extra.logicalId ?? 'NamedQ',
      supersededAt: 1,
      state: {
        physicalId: OLD,
        resourceType: extra.resourceType ?? QUEUE,
        properties: props,
        attributes: {},
        dependencies: [],
      },
    },
  ],
});

const replacement = (
  desired: Record<string, unknown>,
  extra: Partial<ResourceChange> = {}
): ResourceChange => ({
  logicalId: 'NamedQ',
  changeType: 'UPDATE',
  resourceType: QUEUE,
  currentProperties: { QueueName: 'app-qb' },
  desiredProperties: desired,
  propertyChanges: [
    { path: 'QueueName', oldValue: 'app-qb', newValue: desired['QueueName'], requiresReplacement: true },
  ],
  ...extra,
});

describe('supersededCopyNamed (#8751)', () => {
  it('finds the old copy of the same resource the template asks to re-create exactly', () => {
    const state = copyOf({ QueueName: 'app-qa', VisibilityTimeout: 30 });
    const match = supersededCopyNamed(state, 'NamedQ', QUEUE, { QueueName: 'app-qa', VisibilityTimeout: 30 });
    expect(match?.record.state.physicalId).toBe(OLD);
    expect(match?.exact).toBe(true);
  });

  it('prefers an exact copy over a name-only one, whatever their order', () => {
    const exactProps = { QueueName: 'app-qa', VisibilityTimeout: 30 };
    const other = copyOf({ QueueName: 'app-qa', VisibilityTimeout: 60 }).supersededResources![0]!;
    const exact = copyOf(exactProps).supersededResources![0]!;
    for (const rows of [
      [other, exact],
      [exact, other],
    ]) {
      const match = supersededCopyNamed({ supersededResources: rows }, 'NamedQ', QUEUE, { ...exactProps });
      expect(match?.exact).toBe(true);
      expect(match?.record.state.properties).toEqual(exactProps);
    }
  });

  it('skips an old copy whose recorded properties are missing, never throwing', () => {
    const host = {
      supersededResources: [
        { logicalId: 'NamedQ', supersededAt: 1, state: { physicalId: OLD, resourceType: QUEUE } },
      ],
    } as never;
    expect(supersededCopyNamed(host, 'NamedQ', QUEUE, { QueueName: 'app-qa' })).toBeUndefined();
  });

  it('finds a name-only match as not exact', () => {
    const state = copyOf({ QueueName: 'app-qa', FifoQueue: false });
    expect(supersededCopyNamed(state, 'NamedQ', QUEUE, { QueueName: 'app-qa' })?.exact).toBe(false);
  });

  // The same name in another namespace, or anything short of the whole bag,
  // is no proof the copy is the holder (Codex review: a rule on another bus,
  // a new layer version, a case or prefix rewrite).
  it.each([
    ['another name', copyOf({ QueueName: 'app-qc' }), 'NamedQ', { QueueName: 'app-qa' }],
    ['another logical id', copyOf({ QueueName: 'app-qa' }, { logicalId: 'Other' }), 'NamedQ', { QueueName: 'app-qa' }],
    ['another type', copyOf({ QueueName: 'app-qa' }, { resourceType: 'AWS::SNS::Topic' }), 'NamedQ', { QueueName: 'app-qa' }],
    ['a case-only difference', copyOf({ QueueName: 'App-QA' }), 'NamedQ', { QueueName: 'app-qa' }],
    ['a masked recorded name', copyOf({ QueueName: '***' }), 'NamedQ', { QueueName: '***' }],
    ['an intrinsic desired name', copyOf({ QueueName: 'app-qa' }), 'NamedQ', { QueueName: { Ref: 'X' } }],
    ['no superseded copies', { supersededResources: [] }, 'NamedQ', { QueueName: 'app-qa' }],
  ])('answers nothing for %s', (_n, state, logicalId, desired) => {
    expect(supersededCopyNamed(state, logicalId, QUEUE, desired)).toBeUndefined();
  });

  it('answers nothing for a type with no explicit name property', () => {
    const state = copyOf({ x: 1 }, { resourceType: 'AWS::IAM::Policy' });
    expect(supersededCopyNamed(state, 'NamedQ', 'AWS::IAM::Policy', { x: 1 })).toBeUndefined();
  });

  it('matches an IAM role re-created under its old RoleName (the integ shape)', () => {
    const props = { RoleName: 'app-role-b', Description: 'v2', AssumeRolePolicyDocument: { Statement: [] } };
    const state = copyOf(props, { logicalId: 'Role', resourceType: 'AWS::IAM::Role' });
    expect(supersededCopyNamed(state, 'Role', 'AWS::IAM::Role', { ...props })?.exact).toBe(true);
  });
});

describe('ownNameHolderAdvice (#8751)', () => {
  it('names the old copy and the rollback, never "if it is yours"', () => {
    const advice = ownNameHolderAdvice(copyOf({ QueueName: 'app-qa' }), 'MyStack', 'NamedQ', QUEUE, {
      QueueName: 'app-qa',
    });
    expect(advice).toContain("This stack's state keeps an old copy of this resource under that name");
    expect(advice).toContain("The holder is this stack's own old copy of NamedQ");
    expect(advice).toContain('cdkd rollback MyStack');
    expect(advice).toContain('Do not delete that copy by hand');
    // No physical id: it can spell a secret-derived name.
    expect(advice).not.toContain(OLD);
  });

  it('conditions a name-only match on the holder being that copy, never advising a delete', () => {
    const advice = ownNameHolderAdvice(copyOf({ QueueName: 'app-qa', FifoQueue: false }), 'MyStack', 'NamedQ', QUEUE, {
      QueueName: 'app-qa',
    });
    expect(advice).toContain('If the holder is that copy');
    expect(advice).toContain('cdkd rollback MyStack');
    expect(advice).toContain('do not delete it by hand');
    expect(advice).not.toContain('if it is yours');
    expect(advice).not.toContain(OLD);
  });

  it('gives no advice when no old copy matches', () => {
    expect(ownNameHolderAdvice({}, 'MyStack', 'NamedQ', QUEUE, { QueueName: 'app-qa' })).toBeUndefined();
    expect(ownNameHolderAdvice(undefined, 'MyStack', 'NamedQ', QUEUE, { QueueName: 'app-qa' })).toBeUndefined();
  });

  const advise = (type: string, recorded: Record<string, unknown>, desired: Record<string, unknown>, id = 'NamedQ') =>
    ownNameHolderAdvice(copyOf(recorded, { resourceType: type }), 'MyStack', id, type, desired);

  it('never leaves the holder to be deleted, for any type with a name rule or none', () => {
    const types = [
      ...new Set([...Object.keys(FALLBACK_NAME_RULES), ...Object.keys(REVERSE_REPLACEMENT_NAME_KEYS)]),
      'AWS::Made::Up',
    ];
    expect(types.length).toBeGreaterThan(100);
    for (const type of types) {
      const property = FALLBACK_NAME_RULES[type]?.nameProperty ?? 'Name';
      const advice = advise(type, { [property]: 'app-a', x: 1 }, { [property]: 'app-a' });
      expect(advice, type).toContain('cdkd rollback MyStack');
      expect(advice, type).toContain('do not delete it by hand');
      expect(advice, type).not.toContain('if it is yours');
    }
  });

  it('gives no advice where both names are readable and differ', () => {
    expect(advise('AWS::SSM::Document', { Name: 'app-a' }, { Name: 'app-c' })).toBeUndefined();
    expect(advise(QUEUE, { QueueName: 'app-a' }, { QueueName: 'app-c' })).toBeUndefined();
  });

  it('asks about a copy whose name it cannot read, or that differs in letter case only', () => {
    expect(advise('AWS::SSM::Document', { Name: '***' }, { Name: 'app-c' })).toContain('If the holder is that copy');
    expect(advise('AWS::SSM::Document', { Name: 'app-a' }, {})).toContain('If the holder is that copy');
    expect(advise('AWS::SSM::Document', { Name: 'App-A' }, { Name: 'app-a' })).toContain('If the holder is that copy');
  });

  it("gives no advice for another resource's copy", () => {
    expect(advise('AWS::SSM::Document', { Name: 'app-a' }, { Name: 'app-a' }, 'Other')).toBeUndefined();
  });

  it('reads an old copy of another type by its own name property', () => {
    const table = (name: string) =>
      ownNameHolderAdvice(
        copyOf({ TableName: name }, { resourceType: 'AWS::DynamoDB::Table' }),
        'MyStack',
        'NamedQ',
        'AWS::DynamoDB::GlobalTable',
        { TableName: 'app-a' }
      );
    expect(table('app-a')).toContain('If the holder is that copy');
    expect(table('app-b')).toBeUndefined();
  });

  it('takes a name a provider rewrites as the one it sends', () => {
    expect(advise('AWS::IAM::Role', { RoleName: 'app_a' }, { RoleName: 'app-a' })).toContain('If the holder is that copy');
    expect(advise('AWS::IAM::Role', { RoleName: 'app_a' }, { RoleName: 'app-b' })).toBeUndefined();
  });

  it('ignores a trailing character a provider drops from the name', () => {
    expect(advise('AWS::IAM::Role', { RoleName: 'app_' }, { RoleName: 'app' })).toContain('If the holder is that copy');
  });

  it('allows for a name sent with the stack name in front on one side only', () => {
    for (const [held, asked] of [['app', 'MyStack-app'], ['MyStack-app', 'app']] as const) {
      expect(advise('AWS::IAM::Role', { RoleName: held }, { RoleName: asked })).toContain('If the holder is that copy');
      expect(advise('AWS::SSM::Document', { Name: held }, { Name: asked })).toBeUndefined();
    }
  });

  it('allows for a name shortened with a hash', () => {
    const LB = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
    const long = 'a'.repeat(25);
    const sent = withStackScope({ stackName: 'MyStack', stackInstanceId: undefined, nameGenerations: new Map() }, () => generateResourceName(long, { maxLength: 32 }));
    expect(sent).toMatch(/^MyStack-a+-[0-9a-f]{8}$/);
    expect(advise(LB, { Name: long }, { Name: sent })).toContain('If the holder is that copy');
    expect(advise(LB, { Name: sent }, { Name: long })).toContain('If the holder is that copy');
    expect(advise(LB, { Name: long }, { Name: 'other' })).toBeUndefined();
  });

  it('compares the parent of a copy recorded under the same name', () => {
    const rule = (bus: string) =>
      advise(
        'AWS::Events::Rule',
        { Name: 'r', EventBusName: 'bus-a', Description: 'x' },
        { Name: 'r', EventBusName: bus }
      );
    expect(rule('bus-b')).toBeUndefined();
    expect(rule('bus-a')).toContain('recorded under that name');
    const table = (db: string) =>
      advise(
        'AWS::Glue::Table',
        { DatabaseName: 'PROD', TableInput: { Name: 't', Description: 'x' } },
        { DatabaseName: db, TableInput: { Name: 't' } }
      );
    expect(table('prod')).toContain('If the holder is that copy');
    expect(table('dev')).toBeUndefined();
  });

  it('does not read a second name path past a masked first one', () => {
    const DB = 'AWS::Glue::Database';
    expect(REVERSE_REPLACEMENT_NAME_KEYS[DB]?.name).toEqual([['DatabaseInput', 'Name'], ['DatabaseName']]);
    const asked = { DatabaseInput: { Name: 'app-a' }, DatabaseName: 'app-y' };
    expect(advise(DB, { DatabaseInput: { Name: '***' }, DatabaseName: 'app-x' }, asked)).toContain(
      'If the holder is that copy'
    );
    expect(advise(DB, { DatabaseInput: { Name: { Ref: 'P' } }, DatabaseName: 'app-x' }, asked)).toContain(
      'If the holder is that copy'
    );
    expect(advise(DB, { DatabaseName: 'app-b' }, asked)).toBeUndefined();
  });

  it('gives no advice for a copy of that name under another parent', () => {
    const stage = (api: string) =>
      advise('AWS::ApiGateway::Stage', { StageName: 'prod', RestApiId: 'api1' }, { StageName: 'prod', RestApiId: api });
    expect(stage('api2')).toBeUndefined();
    expect(stage('api1')).toContain('If the holder is that copy');
  });

  it('cannot tell a parent written as an ARN from one written as a name', () => {
    const endpoint = (fn: string) =>
      advise(
        'AWS::Lambda::WebFunctionEndpoint',
        { EndpointName: 'e', FunctionName: 'my-fn' },
        { EndpointName: 'e', FunctionName: fn }
      );
    expect(endpoint('arn:aws:lambda:us-east-1:123456789012:function:my-fn')).toContain('If the holder is that copy');
    expect(endpoint('other-fn')).toBeUndefined();
  });

  it('names cdkd state orphan where the newer copy is no longer in state', () => {
    const props = { QueueName: 'app-qa' };
    const advice = (resources: Record<string, never>) =>
      ownNameHolderAdvice(copyOf(props), 'MyStack', 'NamedQ', QUEUE, props, resources);
    expect(advice({})).toContain('cdkd state orphan');
    expect(advice({ NamedQ: {} as never })).toContain('cdkd rollback MyStack');
  });

  it('offers cdkd rollback only for a deploy that failed', () => {
    expect(advise('AWS::SSM::Document', { Name: 'app-a' }, { Name: 'app-a' })).toContain(
      'If that deploy failed, run'
    );
  });
});

describe('ownNameHolderWarnings (#8751)', () => {
  const state = copyOf({ QueueName: 'app-qa' });

  it('warns for a replacement re-creating the old copy, naming cdkd rollback', () => {
    const [warning, ...rest] = ownNameHolderWarnings('MyStack', [replacement({ QueueName: 'app-qa' })], state);
    expect(rest).toEqual([]);
    expect(warning).toContain('NamedQ (AWS::SQS::Queue) is replaced under a name an old copy of it');
    expect(warning).toContain('cdkd rollback MyStack');
    expect(warning).not.toContain(OLD);
  });

  it.each([
    [
      'an in-place update',
      replacement(
        { QueueName: 'app-qa' },
        {
          propertyChanges: [
            { path: 'QueueName', oldValue: 'app-qb', newValue: 'app-qa', requiresReplacement: false },
          ],
        }
      ),
    ],
    ['a create', replacement({ QueueName: 'app-qa' }, { changeType: 'CREATE' })],
    ['a replacement under another name', replacement({ QueueName: 'app-qz' })],
    ['a name-only match', replacement({ QueueName: 'app-qa', FifoQueue: true })],
  ])('stays quiet for %s', (_n, change) => {
    expect(ownNameHolderWarnings('MyStack', [change], state)).toEqual([]);
  });

  // A layer version publishes another version under the same name, and an
  // IAM or ELBv2 name depends on the prefix flag: the deploy may succeed.
  it.each([
    ['AWS::Lambda::LayerVersion', 'LayerName'],
    ['AWS::IAM::Role', 'RoleName'],
    ['AWS::ElasticLoadBalancingV2::TargetGroup', 'Name'],
  ])('stays quiet for %s, whose name is not exclusive as written', (type, property) => {
    const props = { [property]: 'app-qa' };
    const change = replacement(props, { resourceType: type });
    expect(ownNameHolderWarnings('MyStack', [change], copyOf(props, { resourceType: type }))).toEqual([]);
  });
});

describe('refusedBeforeApplyingUnlessReplayed (#8751)', () => {
  it('marks a refusal whose collision is this call', () => {
    const refusal = refusedBeforeApplyingUnlessReplayed(new Error('exists'), new Error('refused'));
    expect(isRefusedBeforeApplying(refusal, 'Fn')).toBe(true);
  });

  it('leaves unmarked a refusal whose collision an earlier attempt may have caused', () => {
    const refusal = refusedBeforeApplyingUnlessReplayed(
      markReplayMayCollide(new Error('exists')),
      new Error('refused')
    );
    expect(isRefusedBeforeApplying(refusal, 'Fn')).toBe(false);
  });
});

// Class closure (recurrence of #5143): every container of the state record is
// searched by identity, and each one's remedy names the holder as this stack's.
describe('ownStateRecordHolding over every state container (#8751)', () => {
  const containers = Object.keys(OWN_RECORD_READERS);
  const record = (resourceType: string, physicalId: string) => ({
    physicalId,
    resourceType,
    properties: {},
    attributes: {},
    dependencies: [],
  });
  const hostWith = (container: string, state: ReturnType<typeof record>) =>
    ({
      resources: container === 'resources' ? { Other: state } : {},
      supersededResources:
        container === 'supersededResources' ? [{ logicalId: 'Other', supersededAt: 1, state }] : [],
      orphans: container === 'orphans' ? [{ logicalId: 'Other', orphanedAt: 1, state }] : [],
    }) as never;

  it('has a reader per container and nothing else, and searches each', () => {
    expect([...containers].sort()).toEqual(['orphans', 'resources', 'supersededResources']);
    expect([...SEARCH_ORDER].sort()).toEqual([...containers].sort());
  });

  it("finds an old copy before the stale live row of the deploy's start record", () => {
    const state = record(QUEUE, OLD);
    const host = {
      resources: { Other: state },
      supersededResources: [{ logicalId: 'Other', supersededAt: 1, state }],
    } as never;
    expect(ownStateRecordHolding(host, QUEUE, (id) => id === OLD)?.container).toBe('supersededResources');
  });

  it.each(containers)("finds a holder in %s and names it as this stack's", (container) => {
    const found = ownStateRecordHolding(hostWith(container, record(QUEUE, OLD)), QUEUE, (id) => id === OLD);
    expect(found?.container).toBe(container);
    const remedy = ownStateRecordRemedy(found!, 'MyStack');
    expect(remedy).toContain('Other');
    expect(remedy).not.toContain(OLD);
    expect(remedy).not.toContain('if it is yours');
  });

  it.each(containers.flatMap((c) => [[c, 'another type'], [c, 'another id']]))(
    'finds nothing in %s for %s',
    (container, variant) => {
      const state = variant === 'another type' ? record('AWS::SNS::Topic', OLD) : record(QUEUE, `${OLD}-x`);
      expect(ownStateRecordHolding(hostWith(container, state), QUEUE, (id) => id === OLD)).toBeUndefined();
    }
  );

  it('skips malformed rows rather than reading them', () => {
    const host = {
      resources: { Bad: null },
      supersededResources: [{ logicalId: 1 }, null],
      orphans: 'not a list',
    } as never;
    expect(ownStateRecordHolding(host, QUEUE, () => true)).toBeUndefined();
  });

  it('names the command that keeps an old copy whose newer copy left the state (#9266)', () => {
    const row = copyOf({ QueueName: 'app-qa' }).supersededResources![0]!;
    const record = { container: 'supersededResources' as const, logicalId: row.logicalId, state: row.state };
    const gone = ownStateRecordRemedy(record, 'App', {});
    expect(gone).toContain('cdkd state orphan App --resource NamedQ');
    expect(gone).not.toContain('cdkd rollback');
    expect(gone).toContain('cdkd import');
    expect(ownStateRecordRemedy(record, 'App~Child', {})).not.toContain('cdkd import');
    for (const resources of [{ NamedQ: row.state }, undefined]) {
      expect(ownStateRecordRemedy(record, 'App', resources)).toContain('cdkd rollback App');
    }
  });

  it('words an orphan record conditionally: it may have been kept on purpose', () => {
    const remedy = ownStateRecordRemedy(
      { container: 'orphans', logicalId: 'Other', state: record(QUEUE, OLD) },
      'MyStack'
    );
    expect(remedy).toContain('DeletionPolicy: Retain');
    expect(remedy).toContain('If the holder is still that resource');
  });
});
