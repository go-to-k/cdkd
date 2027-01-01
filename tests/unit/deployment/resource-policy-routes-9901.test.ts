/**
 * Each route that settles a `DeletionPolicy` / `UpdateReplacePolicy` intrinsic, and each delete an
 * unsettled one decides (go-to-k/cdkd#9901).
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: vi.fn(() => ({
    send: vi.fn().mockResolvedValue({ Account: '123456789012', Arn: 'arn:aws:iam::1:user/t' }),
    destroy: vi.fn(),
  })),
}));

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { recordAssumedConditions } from '../../../src/deployment/assumed-conditions.js';
import { settleDeployPolicies } from '../../../src/deployment/deploy-engine/deploy-flow/conditions.js';
import { provisionDelete } from '../../../src/deployment/deploy-engine/delete.js';
import { deleteSupersededEntry } from '../../../src/deployment/superseded-resources.js';
import { DeployedParameters } from '../../../src/cli/commands/import-deployed-parameters.js';
import { resolveImportedProperties } from '../../../src/cli/commands/import/resolve-properties.js';
import { settleRecordedPolicies } from '../../../src/state/recorded-policies.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { earlierRunOf } from '../../../src/deployment/deploy-engine/earlier-run.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { plannedSsmWrites } from '../../../src/analyzer/run-ssm-writes.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const policy = { 'Fn::If': ['IsProd', 'Retain', 'Delete'] };
const template = (condition: unknown = { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] }) =>
  ({
    Parameters: { Stage: { Type: 'String', Default: 'dev' } },
    Conditions: { IsProd: condition },
    Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: {}, DeletionPolicy: policy, UpdateReplacePolicy: policy } },
  }) as unknown as CloudFormationTemplate;
const row = () => ({
  physicalId: 'q',
  resourceType: 'AWS::SQS::Queue',
  properties: {},
  deletionPolicy: policy as never,
  updateReplacePolicy: policy as never,
});
const state = (resources: StackState['resources'] = {}): StackState =>
  ({ stackName: 'S', region: 'us-east-1', version: 16, lastModified: 0, outputs: {}, resources });

const engine = {
  options: {},
  resolver: new IntrinsicFunctionResolver('us-east-1'),
  resolverContextDeps: () => ({
    options: {},
    resolver: undefined,
    secretsRun: () => ({ perResourceSecrets: new Map() }),
    noEchoRun: () => ({ heldReferences: { own: new Map() } }),
    healBaseline: () => ({}),
    attributeHealer: () => ({}),
    recordedImports: () => [],
    recordedOutputReads: () => [],
    runProducerRegionEvidence: () => undefined,
    runStackIdTail: () => undefined,
    runResolvedStackName: () => undefined,
    signalReceiverStackId: () => undefined,
  }),
} as unknown as DeployEngine;

describe('deploy', () => {
  const settle = (conditions: Record<string, boolean>) =>
    settleDeployPolicies(engine, {
      stackName: 'S',
      template: template(),
      currentState: state(),
      parameterValues: { Stage: 'prod' },
      conditions,
    });

  it('settles both attributes', async () => {
    expect((await settle({ IsProd: true })).Resources['Q']).toMatchObject({
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    });
    expect((await settle({ IsProd: false })).Resources['Q']!.DeletionPolicy).toBe('Delete');
  });

  it('refuses a policy on a condition it only assumes false', async () => {
    const conditions = { IsProd: false };
    recordAssumedConditions(conditions, new Set(['IsProd']));
    await expect(settle(conditions)).rejects.toThrow(/reads condition IsProd, which cdkd could not evaluate/);
  });
});

describe('the earlier run and diff', () => {
  it('settles what the earlier deploy was given', async () => {
    const run = new DeployEngine(
      {} as never, {} as never, {} as never, {} as never, {} as never,
      { dryRun: false, parameters: { Stage: 'dev' }, earlier: { parameters: { Stage: 'prod' } } } as never,
      'us-east-1'
    );
    const earlier = await earlierRunOf(run, {
      stackName: 'S',
      template: template(),
      currentState: state(),
      parameterValues: { Stage: 'dev' },
      conditions: { IsProd: false },
    });
    expect(JSON.stringify(earlier)).toContain('"DeletionPolicy":"Retain"');
  });

  const diff = (t: CloudFormationTemplate, resources: StackState['resources'], parameters: Record<string, string>) =>
    computeStackDiff(
      state(resources), t, 'us-east-1', 'S',
      { getState: async () => null } as unknown as S3StateBackend,
      new DiffCalculator(),
      { parameters }
    );

  it('compares the settled policy with the record', async () => {
    const recorded = { ...row(), deletionPolicy: 'Retain', updateReplacePolicy: 'Retain' } as const;
    const same = await diff(template(), { Q: recorded }, { Stage: 'prod' });
    expect(same.changes.get('Q')!.changeType).toBe('NO_CHANGE');
    const moved = await diff(template(), { Q: recorded }, { Stage: 'dev' });
    expect(moved.changes.get('Q')!.changeType).toBe('UPDATE');
  });

  it('shows a policy it cannot know as written', async () => {
    const t = template();
    t.Parameters = { Stage: { Type: 'String' } } as never;
    const recorded = { ...row(), deletionPolicy: 'Delete', updateReplacePolicy: 'Delete' } as const;
    const { changes } = await diff(t, { Q: recorded }, {});
    expect(changes.get('Q')!.changeType).toBe('UPDATE');
    expect(JSON.stringify(changes.get('Q'))).toContain('IsProd');
  });

  it.each([
    [policy, 'unknown'],
    ['Delete', 'removed'],
    ['Retain', undefined],
  ])('previews the old name of a renamed SSM parameter under %j', async (UpdateReplacePolicy, kind) => {
    const type = 'AWS::SSM::Parameter';
    const planned = await plannedSsmWrites({
      stackName: 'S',
      region: 'us-east-1',
      changes: new Map([['P', { logicalId: 'P', changeType: 'UPDATE', resourceType: type } as never]]),
      template: { Resources: { P: { Type: type, Properties: { Type: 'String', Name: '/new', Value: 'v' }, UpdateReplacePolicy } } } as never,
      resources: { P: { physicalId: '/old', resourceType: type, properties: {} } },
      resolve: async (v) => v,
      readsUnknown: () => false,
      holdsSecret: () => false,
      gated: new Set(), mayWriteFrom: () => () => false,
    });
    const old = [...planned.get('P')!.parameters].find(([key]) => key.includes('old'));
    expect(old?.[1].kind).toBe(kind);
  });
});

describe('import', () => {
  const imported = async (deployed: DeployedParameters | undefined, condition?: unknown) => {
    warn.mockClear();
    const s = state({ Q: row() });
    const logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
    await resolveImportedProperties(s, template(condition), 'us-east-1', {} as S3StateBackend, logger as never, deployed);
    const { deletionPolicy, updateReplacePolicy } = s.resources['Q']!;
    return [deletionPolicy, updateReplacePolicy, warn.mock.calls.length > 0];
  };
  const stage = (ParameterValue: string) =>
    DeployedParameters.fromDescribeStacks([{ ParameterKey: 'Stage', ParameterValue }]);

  it.each<[string, DeployedParameters | undefined, unknown, unknown[]]>([
    ['the deployed value is the Default', stage('dev'), undefined, ['Delete', 'Delete', false]],
    ['there is no CloudFormation stack', undefined, undefined, ['Delete', 'Delete', false]],
    ['the deployed value differs', stage('prod'), undefined, ['Retain', 'Retain', true]],
    ['the deployed values are unreadable', DeployedParameters.unavailable(), undefined, ['Retain', 'Retain', true]],
    ['a condition reads the stack name', stage('dev'), { 'Fn::Equals': [{ Ref: 'AWS::StackName' }, 'x'] }, ['Retain', 'Retain', true]],
  ])('records the policy when %s', async (_name, deployed, condition, expected) => {
    expect(await imported(deployed, condition)).toEqual(expected);
  });
});

describe('a policy an older cdkd recorded unsettled', () => {
  const old = (): StackState => {
    const s = state({ Q: row() });
    s.supersededResources = [
      { logicalId: 'Q', supersededAt: 1, state: row(), updateReplacePolicy: policy as never },
    ];
    settleRecordedPolicies(s);
    return s;
  };

  it('keeps a removed resource and says why', async () => {
    warn.mockClear();
    const s = old();
    await provisionDelete(
      { logger: { info: vi.fn(), warn, debug: vi.fn() }, owner: {}, stackRegion: 'us-east-1', stateBackend: { getRetainedResources: vi.fn() } } as never,
      'Q',
      { logicalId: 'Q', changeType: 'DELETE', resourceType: 'AWS::SQS::Queue' } as never,
      s.resources,
      'S'
    );
    expect(s.resources).toEqual({});
    expect(String(warn.mock.calls)).toContain('without resolving it');
  });

  it('keeps the old copy a replacement left', async () => {
    const provider = { delete: vi.fn() };
    const entry = { ...old().supersededResources![0]! };
    const outcome = await deleteSupersededEntry(entry, { provider, region: 'us-east-1' } as never);
    expect(outcome).toMatchObject({ kind: 'notDeleted' });
    expect(provider.delete).not.toHaveBeenCalled();
  });
});
