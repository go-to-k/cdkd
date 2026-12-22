import { describe, it, expect, vi } from 'vite-plus/test';

// go-to-k/cdkd#8875 (recurrence of #8709): removals CloudFormation answers with a replacement,
// which cdkd planned in place, so Cloud Control refused each as NotUpdatable.

vi.mock('../../../src/utils/logger.js', () => {
  const noop = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...noop, child: () => noop }) };
});

vi.mock('../../../src/provisioning/create-only-properties.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-properties.js')
  >('../../../src/provisioning/create-only-properties.js');
  const { CREATE_ONLY_PATHS_SNAPSHOT } = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-snapshot.generated.js')
  >('../../../src/provisioning/create-only-snapshot.generated.js');
  return {
    ...actual,
    getCreateOnlyPropertyPaths: async (type: string) =>
      actual.withSpecReplacementPaths(type, CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
  };
});

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { refuseStatefulPropertyReplacement } from '../../../src/deployment/deploy-engine/update-replace/preflight.js';
import { isStatefulRecreateTargetForReplace } from '../../../src/provisioning/stateful-types.js';
import { findTopLevelRequiredViolation } from '../../../src/provisioning/top-level-required.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;

async function diff(
  type: string,
  before: Bag,
  after: Bag,
  updatePolicy?: Bag
): Promise<ResourceChange | undefined> {
  const state: StackState = {
    version: 1,
    stackName: 'Removal8875',
    resources: { R: { physicalId: 'p-1', resourceType: type, properties: before, attributes: {} } },
    outputs: {},
    lastModified: 0,
  };
  const changes = await new DiffCalculator().calculateDiff(state, {
    Resources: {
      R: { Type: type, Properties: after, ...(updatePolicy && { UpdatePolicy: updatePolicy }) },
    },
  });
  return changes.get('R');
}

const replaces = async (
  type: string,
  key: string,
  before: Bag,
  after: Bag,
  updatePolicy?: Bag
): Promise<boolean | undefined> =>
  (await diff(type, before, after, updatePolicy))?.propertyChanges?.find((c) => c.path === key)
    ?.requiresReplacement;

const ES = 'AWS::Elasticsearch::Domain';
const ENDPOINT = 'AWS::RDS::DBClusterEndpoint';
const KB = 'AWS::Wisdom::KnowledgeBase';
const RULE = 'AWS::Route53Resolver::ResolverRule';
const SM = 'AWS::SageMaker::Domain';
const named = {
  DBClusterEndpointIdentifier: 'ep',
  DBClusterIdentifier: 'c',
  CustomEndpointType: 'ANY',
};

const REPLACED: ReadonlyArray<readonly [string, string, unknown, Bag]> = [
  [ES, 'NodeToNodeEncryptionOptions', { Enabled: true }, {}],
  [ES, 'EncryptionAtRestOptions', { Enabled: 'true' }, {}],
  [ES, 'EncryptionAtRestOptions', { Enabled: true, KmsKeyId: 'k' }, {}],
  [ES, 'VPCOptions', { SubnetIds: ['subnet-1'], SecurityGroupIds: ['sg-1'] }, {}],
  [ES, 'ElasticsearchVersion', '7.10', {}],
  [RULE, 'DomainName', 'example.com', { RuleType: 'FORWARD' }],
  [SM, 'VpcId', 'vpc-1', { DomainName: 'd' }],
  [ENDPOINT, 'StaticMembers', ['i-1'], named],
  [ENDPOINT, 'ExcludedMembers', ['i-1'], named],
  [KB, 'VectorIngestionConfiguration', { ChunkingConfiguration: {} }, { Name: 'kb' }],
];

describe('removals CloudFormation answers with a replacement (go-to-k/cdkd#8875)', () => {
  it.each(REPLACED)('%s: removing %s %j replaces', async (type, key, value, rest) => {
    expect(await replaces(type, key, { ...rest, [key]: value }, rest)).toBe(true);
  });

  it.each([
    [ES, 'NodeToNodeEncryptionOptions', { Enabled: false }],
    [ES, 'EncryptionAtRestOptions', {}],
    [ES, 'VPCOptions', { SubnetIds: [] }],
    [ENDPOINT, 'StaticMembers', []],
  ])('%s: removing %s %j, which left the setting unset, stays in place', async (type, key, value) => {
    expect(await replaces(type, key, { [key]: value }, {})).toBe(false);
  });

  it('swapping one endpoint member list for the other stays in place, in both directions', async () => {
    for (const [from, to] of [
      ['StaticMembers', 'ExcludedMembers'],
      ['ExcludedMembers', 'StaticMembers'],
    ] as const) {
      const before = { ...named, [from]: ['i-1'] };
      expect(await replaces(ENDPOINT, from, before, { ...named, [to]: ['i-2'] }), from).toBe(false);
      expect(
        await replaces(ENDPOINT, from, before, { ...named, [to]: { 'Fn::Split': [',', 'x'] } }),
        `${from}, unresolved sibling`
      ).toBe(false);
      expect(await replaces(ENDPOINT, from, before, { ...named, [to]: [] }), `${from}, empty`).toBe(true);
    }
  });

  it('EnableVersionUpgrade keeps the version removal in place', async () => {
    const before = { ElasticsearchVersion: '7.10' };
    expect(
      await replaces(ES, 'ElasticsearchVersion', before, {}, { EnableVersionUpgrade: true })
    ).toBe(false);
  });

  it('a change of the same setting keeps its own measured verdict', async () => {
    const key = 'NodeToNodeEncryptionOptions';
    expect(await replaces(ES, key, { [key]: { Enabled: false } }, { [key]: { Enabled: true } })).toBe(
      false
    );
    expect(
      await replaces(ENDPOINT, 'StaticMembers', { StaticMembers: ['a'] }, { StaticMembers: ['b'] })
    ).toBe(false);
  });
});

/** The refusal the plan prints for the change, or undefined when the deploy goes on. */
async function refusal(
  type: string,
  before: Bag,
  after: Bag,
  forceStatefulRecreation = false
): Promise<string | undefined> {
  const change = await diff(type, before, after);
  const currentResource = {
    physicalId: 'p-1',
    resourceType: type,
    properties: before,
    attributes: {},
  } as ResourceState;
  try {
    refuseStatefulPropertyReplacement(
      { forceStatefulRecreation, replace: false, stackRegion: 'us-east-1' },
      {
        change: change!,
        currentProps: before,
        currentResource,
        logicalId: 'R',
        oldResourceType: type,
        resourceType: type,
        typeChanged: false,
      }
    );
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

describe('the stateful guard on each new rule', () => {
  // A resolver rule holds no data of its own.
  const STATELESS = new Set([RULE]);

  it.each(REPLACED)('%s: removing %s %j', async (type, key, value, rest) => {
    const before = { ...rest, [key]: value };
    const stateless = STATELESS.has(type);
    expect(isStatefulRecreateTargetForReplace(type, before, undefined) === null).toBe(stateless);
    const message = await refusal(type, before, rest);
    if (stateless) {
      expect(message).toBeUndefined();
    } else {
      expect(message).toContain('stateful');
      expect(message).toContain('--force-stateful-recreation');
    }
  });

  it('a named endpoint is told to change its identifier, as CloudFormation asks', async () => {
    const message = await refusal(ENDPOINT, { ...named, StaticMembers: ['i-1'] }, named);
    expect(message).toContain('the template declares DBClusterEndpointIdentifier');
    expect(message).toContain('To replace it, change DBClusterEndpointIdentifier as well');
    expect(message).toContain('--force-stateful-recreation alone cannot replace it');
    const renamed = { ...named, DBClusterEndpointIdentifier: 'ep2' };
    const other = await refusal(ENDPOINT, { ...named, StaticMembers: ['i-1'] }, renamed);
    expect(other).not.toContain('alone cannot replace it');
  });

  it('a kept knowledge base name is named in the refusal', async () => {
    const KB = 'AWS::Wisdom::KnowledgeBase';
    const kept = { Name: 'kb', KnowledgeBaseType: 'MANAGED' };
    const message = await refusal(KB, { ...kept, VectorIngestionConfiguration: { ChunkingConfiguration: {} } }, kept);
    expect(message).toContain('the template declares Name');
    expect(message).toContain('To replace it, change Name as well');
  });

  it('an endpoint has no generated name: its identifier is required', () => {
    const { DBClusterEndpointIdentifier: _, ...unnamed } = named;
    expect(findTopLevelRequiredViolation(ENDPOINT, unnamed, undefined)?.missing).toEqual([
      'DBClusterEndpointIdentifier',
    ]);
  });
});
